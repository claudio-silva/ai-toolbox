import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Clock } from './clock.ts';
import type { Config } from './config.ts';
import { RequestError } from './errors.ts';
import { prepareUpload, type Upload } from './files.ts';
import type { Store } from './store.ts';

export const MAX_SENT_BYTES = 15 * 1024 * 1024;
const DAY = 24 * 60 * 60_000;
/** Files sent by a client are removed when they were neither used nor sent again for this time. */
const KEEP_SENT_MS = 7 * DAY;

const SIGNATURES = { jpg: Buffer.from([0xff, 0xd8, 0xff]), png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) };
const partOf = (path: string) => `${path}.part`;

/**
 * The files that clients can upload to a site. The owner puts them in the folder of the client, or the client sends
 * them. Only the second ones are recorded in the database, and only those are ever removed.
 */
export class Uploads {
  private readonly config: Config;
  private readonly store: Store;
  private readonly clock: Clock;

  constructor(parts: { config: Config; store: Store; clock: Clock }) {
    this.config = parts.config;
    this.store = parts.store;
    this.clock = parts.clock;
  }

  /** Stores a picture under its own hash. */
  put(client: string, name: string, bytes: Buffer): void {
    const [, hash, type] = /^([0-9a-f]{64})\.(jpg|png)$/.exec(name) ?? [];
    if (hash === undefined) throw new RequestError(400, 'the name must be the SHA-256 of the file, in lowercase hexadecimal, followed by .jpg or .png');
    const { uploadDir } = this.config.clients[client]!;
    if (uploadDir === undefined) throw new RequestError(400, 'this client has no folder of files');
    const isOriginal = (content: Buffer) => createHash('sha256').update(content).digest('hex') === hash;
    if (!isOriginal(bytes)) throw new RequestError(400, 'the content does not have the hash of the name');
    const signature = SIGNATURES[type as keyof typeof SIGNATURES];
    if (!bytes.subarray(0, signature.length).equals(signature)) throw new RequestError(400, `the content is not a ${type === 'jpg' ? 'JPEG' : 'PNG'} picture`);

    mkdirSync(uploadDir, { recursive: true });
    const path = join(realpathSync(uploadDir), name);
    if (existsSync(path) && !this.store.isSentFile(path)) {
      if (isOriginal(readFileSync(path))) return;
      throw new RequestError(400, 'the folder already has another file with this name, which was not sent by a client');
    }
    // Recorded first, so that nothing that a crash leaves behind stays forever.
    this.store.recordSentFile(path, this.clock.now());
    if (existsSync(path) && isOriginal(readFileSync(path))) return;
    writeFileSync(partOf(path), bytes, { mode: 0o600 });
    renameSync(partOf(path), path);
  }

  /** Copies the files for one upload, which counts as using them. */
  prepare(client: string, files: readonly string[]): Upload {
    const upload = prepareUpload(this.config.clients[client]!.uploadDir, files, join(this.config.dataDir, 'uploads'));
    for (const source of upload.sources) this.store.renewSentFile(source, this.clock.now());
    return upload;
  }

  /** Removes the sent files that are no longer in use. One that cannot be removed now is left for the next time. */
  prune(): void {
    for (const path of this.store.sentFilesBefore(this.clock.now() - KEEP_SENT_MS)) {
      try {
        for (const file of [partOf(path), path]) rmSync(file, { force: true });
        this.store.forgetSentFile(path);
      } catch (error) {
        console.error(`could not remove a file sent by a client: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** Prunes now and once a day, until it is aborted. */
  async keepPruned(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      this.prune();
      await this.clock.sleep(DAY, { signal }).catch(() => {});
    }
  }
}
