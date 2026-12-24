import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { StopError } from './errors.ts';

export interface Upload {
  paths: string[];
  /** The SHA-256 of each copy, which is what the site receives. */
  digests: string[];
  cleanup: () => void;
}

/**
 * Copies files of the client's folder to a temporary one, so that what is uploaded cannot change meanwhile. The site
 * receives the original names, so each copy has a folder of its own and two files may have the same name.
 * Links that lead out of the folder are refused.
 */
export function prepareUpload(uploadDir: string | undefined, files: readonly string[], workDir: string): Upload {
  if (!uploadDir) throw new StopError('forbidden', 'this client has no authorized folder of files');
  const root = realpathSync(uploadDir);
  const sources = files.map((file) => {
    const denied = () => new StopError('forbidden', `${file} does not exist in the authorized folder`);
    if (isAbsolute(file)) throw denied();
    let source: string;
    try {
      source = realpathSync(join(root, file));
    } catch {
      throw denied();
    }
    const inside = relative(root, source);
    if (inside.startsWith('..') || isAbsolute(inside) || !statSync(source).isFile()) throw denied();
    return source;
  });
  mkdirSync(workDir, { recursive: true });
  const folder = mkdtempSync(join(workDir, 'upload-'));
  const paths = sources.map((source, index) => {
    const copy = join(folder, String(index + 1), basename(source));
    mkdirSync(dirname(copy));
    copyFileSync(source, copy);
    return copy;
  });
  const digests = paths.map((path) => createHash('sha256').update(readFileSync(path)).digest('hex'));
  return { paths, digests, cleanup: () => rmSync(folder, { recursive: true, force: true }) };
}
