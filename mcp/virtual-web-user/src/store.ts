import { DatabaseSync } from 'node:sqlite';

export type EffectState = 'not_started' | 'unknown' | 'done';

export interface EffectRow {
  client: string;
  key: string;
  authorization: string;
  effect: string;
  account: string;
  object: string;
  state: EffectState;
  /** The identifier the site gave to an object created by the effect. */
  created: string | null;
  /** The JSON of what is needed to look for the proof again. */
  proof: string;
}

export interface RunRow {
  client: string;
  key: string;
  run: string;
  hash: string;
  /** 1 when it is a declared operation. */
  effect: 0 | 1;
  /** The JSON of the result, or null while the execution has not finished. */
  result: string | null;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS runs (
  client TEXT NOT NULL, key TEXT NOT NULL, run TEXT NOT NULL UNIQUE, hash TEXT NOT NULL,
  effect INTEGER NOT NULL, created_at INTEGER NOT NULL, result TEXT, PRIMARY KEY (client, key)
) STRICT;
CREATE TABLE IF NOT EXISTS effects (
  client TEXT NOT NULL, key TEXT NOT NULL, authorization TEXT NOT NULL, effect TEXT NOT NULL,
  account TEXT NOT NULL, object TEXT NOT NULL, state TEXT NOT NULL, created TEXT, proof TEXT NOT NULL,
  intent_at INTEGER NOT NULL, resolved_at INTEGER,
  PRIMARY KEY (client, key), UNIQUE (client, authorization)
) STRICT;
CREATE TABLE IF NOT EXISTS confirmed (
  account TEXT NOT NULL, object TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY (account, object, field)
) STRICT;
CREATE TABLE IF NOT EXISTS held_tabs (target TEXT PRIMARY KEY, account TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS free_tabs (target TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS recipes (client TEXT NOT NULL, name TEXT NOT NULL, definition TEXT NOT NULL, PRIMARY KEY (client, name)) STRICT;
CREATE TABLE IF NOT EXISTS sent_files (path TEXT PRIMARY KEY, used_at INTEGER NOT NULL) STRICT;
`;

type Counter = 'epoch' | 'generation' | 'manual' | 'interrupted' | 'lastInput' | 'refs' | 'journal';

/**
 * The state that has to survive a crash: counters, idempotency keys and the register of effects.
 * The database stays locked while the process lives, so a second service on the same data cannot start.
 */
export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path, { timeout: 0 });
    try {
      this.db.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; BEGIN EXCLUSIVE; COMMIT;');
    } catch (error) {
      this.db.close();
      throw new Error('another instance of the service is already using this data directory', { cause: error });
    }
    this.db.exec(SCHEMA);
  }

  get(name: Counter): number {
    return (this.db.prepare('SELECT value FROM meta WHERE name = ?').get(name)?.value as number | undefined) ?? 0;
  }

  set(name: Counter, value: number): void {
    this.db.prepare('INSERT INTO meta VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value').run(name, value);
  }

  increment(name: Counter, by = 1): number {
    const value = this.get(name) + by;
    this.set(name, value);
    return value;
  }

  findRun(client: string, key: string): RunRow | undefined {
    return this.db.prepare('SELECT client, key, run, hash, effect, result FROM runs WHERE client = ? AND key = ?').get(client, key) as RunRow | undefined;
  }

  findRunById(client: string, run: string): RunRow | undefined {
    return this.db.prepare('SELECT client, key, run, hash, effect, result FROM runs WHERE client = ? AND run = ?').get(client, run) as RunRow | undefined;
  }

  unfinishedRuns(): RunRow[] {
    return this.db.prepare('SELECT client, key, run, hash, effect, result FROM runs WHERE result IS NULL').all() as unknown as RunRow[];
  }

  addRun(row: Omit<RunRow, 'result'>, now: number): void {
    this.db.prepare('INSERT INTO runs (client, key, run, hash, effect, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(row.client, row.key, row.run, row.hash, row.effect, now);
  }

  finishRun(client: string, key: string, result: string): void {
    this.db.prepare('UPDATE runs SET result = ? WHERE client = ? AND key = ?').run(result, client, key);
  }

  /** Forgets old keys of executions without effects. Those with effects are kept forever. */
  pruneRuns(before: number): void {
    this.db
      .prepare('DELETE FROM runs WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM effects e WHERE e.client = runs.client AND e.key = runs.key)')
      .run(before);
  }

  isAuthorizationSpent(client: string, authorization: string): boolean {
    return this.db.prepare('SELECT 1 FROM effects WHERE client = ? AND authorization = ?').get(client, authorization) !== undefined;
  }

  /**
   * Records the intention and spends the authorization, before the first input that may have the effect. The state is
   * `unknown` from the start, so a crash at any later point needs no repair. Fails if the key or the authorization was
   * already used.
   */
  recordIntent(row: Omit<EffectRow, 'state' | 'created'>, now: number): void {
    this.db
      .prepare('INSERT INTO effects (client, key, authorization, effect, account, object, state, proof, intent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(row.client, row.key, row.authorization, row.effect, row.account, row.object, 'unknown', row.proof, now);
  }

  resolveEffect(client: string, key: string, state: EffectState, created: string | null, now: number): void {
    this.db.prepare('UPDATE effects SET state = ?, created = ?, resolved_at = ? WHERE client = ? AND key = ?').run(state, created, now, client, key);
  }

  /** Gives back the key and the authorization of an operation that was proved not to have touched anything. */
  forgetIntent(client: string, key: string): void {
    this.db.prepare('DELETE FROM effects WHERE client = ? AND key = ?').run(client, key);
  }

  /** The effects whose result is not known. */
  unknownEffects(): EffectRow[] {
    return this.db.prepare("SELECT client, key, authorization, effect, account, object, state, created, proof FROM effects WHERE state = 'unknown'").all() as unknown as EffectRow[];
  }

  findEffect(client: string, key: string): EffectRow | undefined {
    return this.db
      .prepare('SELECT client, key, authorization, effect, account, object, state, created, proof FROM effects WHERE client = ? AND key = ?')
      .get(client, key) as EffectRow | undefined;
  }

  /** The objects that earlier effects created in an account. */
  createdIn(account: string): string[] {
    return (this.db.prepare('SELECT created FROM effects WHERE account = ? AND created IS NOT NULL').all(account) as { created: string }[]).map(({ created }) => created);
  }

  /** The last value of a field that the site was seen to have after an effect; undefined when it is not known. */
  confirmed(account: string, object: string, field: string): string | undefined {
    return this.db.prepare('SELECT value FROM confirmed WHERE account = ? AND object = ? AND field = ?').get(account, object, field)?.value as string | undefined;
  }

  /** Null forgets the value, because it may have changed. */
  confirm(account: string, object: string, field: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM confirmed WHERE account = ? AND object = ? AND field = ?').run(account, object, field);
    else this.db.prepare('INSERT INTO confirmed VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value').run(account, object, field, value);
  }

  /** Keeps the tab of a challenge away from every session, until the user solves it. */
  holdTab(target: string, account: string): void {
    this.db.prepare('INSERT OR IGNORE INTO held_tabs VALUES (?, ?)').run(target, account);
  }

  /** The identifiers of the tabs that no session may touch. */
  heldTabs(): Set<string> {
    return new Set((this.db.prepare('SELECT target FROM held_tabs').all() as { target: string }[]).map(({ target }) => target));
  }

  /** Returns the tabs that were held for an account. */
  releaseTabs(account: string): string[] {
    return (this.db.prepare('DELETE FROM held_tabs WHERE account = ? RETURNING target').all(account) as { target: string }[]).map(({ target }) => target);
  }

  /** Remembers a tab of a session with the general policy, whose page may be of any site. */
  noteFreeTab(target: string): void {
    this.db.prepare('INSERT OR IGNORE INTO free_tabs VALUES (?)').run(target);
  }

  freeTabs(): Set<string> {
    return new Set((this.db.prepare('SELECT target FROM free_tabs').all() as { target: string }[]).map(({ target }) => target));
  }

  forgetFreeTab(target: string): void {
    this.db.prepare('DELETE FROM free_tabs WHERE target = ?').run(target);
  }

  /** Whether a write of the action log is known here. The intention is recorded before its line. */
  hasIntent(authorization: string): boolean {
    return this.db.prepare('SELECT 1 FROM effects WHERE authorization = ?').get(authorization) !== undefined;
  }

  findRecipe(client: string, name: string): string | undefined {
    return this.db.prepare('SELECT definition FROM recipes WHERE client = ? AND name = ?').get(client, name)?.definition as string | undefined;
  }

  listRecipes(client: string): { name: string; definition: string }[] {
    return this.db.prepare('SELECT name, definition FROM recipes WHERE client = ? ORDER BY name').all(client) as { name: string; definition: string }[];
  }

  putRecipe(client: string, name: string, definition: string): void {
    this.db.prepare('INSERT INTO recipes VALUES (?, ?, ?) ON CONFLICT (client, name) DO UPDATE SET definition = excluded.definition').run(client, name, definition);
  }

  /** Remembers a file that a client sent, as opposed to those that the owner put in the folder. */
  recordSentFile(path: string, now: number): void {
    this.db.prepare('INSERT INTO sent_files VALUES (?, ?) ON CONFLICT (path) DO UPDATE SET used_at = excluded.used_at').run(path, now);
  }

  isSentFile(path: string): boolean {
    return this.db.prepare('SELECT 1 FROM sent_files WHERE path = ?').get(path) !== undefined;
  }

  /** Does nothing for a file that no client sent. */
  renewSentFile(path: string, now: number): void {
    this.db.prepare('UPDATE sent_files SET used_at = ? WHERE path = ?').run(now, path);
  }

  sentFilesBefore(before: number): string[] {
    return (this.db.prepare('SELECT path FROM sent_files WHERE used_at < ?').all(before) as { path: string }[]).map(({ path }) => path);
  }

  forgetSentFile(path: string): void {
    this.db.prepare('DELETE FROM sent_files WHERE path = ?').run(path);
  }

  close(): void {
    this.db.close();
  }
}
