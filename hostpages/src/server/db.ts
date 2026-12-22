/** SQLite 连接、表结构和事务。 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import path from "node:path";

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS revoked_sessions (
    sid TEXT PRIMARY KEY, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY, mes_id INTEGER NOT NULL UNIQUE CHECK(mes_id > 0),
    login TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','publisher')),
    state TEXT NOT NULL CHECK(state IN ('active','disabled')),
    can_publish INTEGER NOT NULL CHECK(can_publish IN (0,1)), session_epoch INTEGER NOT NULL DEFAULT 0
);
CREATE TRIGGER IF NOT EXISTS last_admin BEFORE UPDATE OF role, state ON users
WHEN OLD.role='admin' AND OLD.state='active' AND (NEW.role!='admin' OR NEW.state!='active')
AND NOT EXISTS(SELECT 1 FROM users WHERE role='admin' AND state='active' AND id!=OLD.id)
BEGIN SELECT RAISE(ABORT,'last admin'); END;
CREATE TABLE IF NOT EXISTS sites (
    id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users,
    slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('live','offline','suspended')),
    password_hash TEXT, password_secret TEXT,
    version TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY(id, version) REFERENCES releases(site_id, version) DEFERRABLE INITIALLY DEFERRED
);
CREATE TABLE IF NOT EXISTS releases (
    site_id INTEGER NOT NULL REFERENCES sites, version TEXT NOT NULL UNIQUE,
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 104857600), created INTEGER NOT NULL DEFAULT (unixepoch()),
    PRIMARY KEY(site_id,version)
);
CREATE TRIGGER IF NOT EXISTS fixed_slug BEFORE UPDATE OF slug ON sites
WHEN NEW.slug != OLD.slug BEGIN SELECT RAISE(ABORT,'fixed address'); END;
CREATE INDEX IF NOT EXISTS site_owner ON sites(owner_id,updated_at);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY, actor_id INTEGER REFERENCES users, action TEXT NOT NULL,
    object_id INTEGER, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS oauth_codes(
    code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
    challenge TEXT NOT NULL, identity TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens(
    token_hash TEXT PRIMARY KEY, identity TEXT NOT NULL, expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS drive_items (
    id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users,
    token TEXT NOT NULL UNIQUE, storage TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('file','folder')),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 104857600), files INTEGER NOT NULL CHECK(files > 0),
    password_hash TEXT, password_secret TEXT, shared INTEGER NOT NULL CHECK(shared IN (0,1)),
    state TEXT NOT NULL CHECK(state IN ('active','suspended')), revision INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TRIGGER IF NOT EXISTS fixed_share_token BEFORE UPDATE OF token, storage ON drive_items
WHEN NEW.token != OLD.token OR NEW.storage != OLD.storage BEGIN SELECT RAISE(ABORT,'fixed share'); END;
CREATE INDEX IF NOT EXISTS drive_owner ON drive_items(owner_id,updated_at);
CREATE TABLE IF NOT EXISTS share_failures (
    drive_id INTEGER NOT NULL REFERENCES drive_items ON DELETE CASCADE,
    client TEXT NOT NULL, created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS share_failure_window ON share_failures(drive_id,created);
CREATE TABLE IF NOT EXISTS access_log (
    id INTEGER PRIMARY KEY, created INTEGER NOT NULL DEFAULT (unixepoch()), kind TEXT NOT NULL,
    site_id INTEGER, drive_id INTEGER, path TEXT, ip TEXT, user_agent TEXT, referer TEXT,
    user_id INTEGER, internal INTEGER NOT NULL DEFAULT 0 CHECK(internal IN (0,1))
);
CREATE INDEX IF NOT EXISTS access_created ON access_log(created);
CREATE INDEX IF NOT EXISTS access_site ON access_log(site_id, created);
CREATE INDEX IF NOT EXISTS access_drive ON access_log(drive_id, created);
CREATE TABLE IF NOT EXISTS site_failures (
    site_id INTEGER NOT NULL REFERENCES sites,
    client TEXT NOT NULL, created INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS site_failure_window ON site_failures(site_id,created);
`;

export type Row = Record<string, SQLInputValue>;
export type Params = SQLInputValue[];

export class Database {
  readonly raw: DatabaseSync;

  constructor(dataDir: string) {
    this.raw = new DatabaseSync(path.join(dataDir, "hostpages.sqlite"), { timeout: 12000 });
    this.raw.exec("PRAGMA journal_mode=WAL");
    this.raw.exec("PRAGMA foreign_keys=ON");
    this.raw.exec(SCHEMA);
    this.migrate();
  }

  /** 为已存在的旧表补列。 */
  private migrate(): void {
    const columns = (table: string) => new Set(this.all<{ name: string }>(`PRAGMA table_info(${table})`).map((row) => row.name));
    if (!columns("drive_items").has("password_secret")) this.raw.exec("ALTER TABLE drive_items ADD COLUMN password_secret TEXT");
    const sites = columns("sites");
    if (!sites.has("password_hash")) this.raw.exec("ALTER TABLE sites ADD COLUMN password_hash TEXT");
    if (!sites.has("password_secret")) this.raw.exec("ALTER TABLE sites ADD COLUMN password_secret TEXT");
  }

  get<T = Row>(sql: string, ...params: Params): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: Params): T[] {
    return this.raw.prepare(sql).all(...params) as T[];
  }

  run(sql: string, ...params: Params): { changes: number; lastId: number } {
    const result = this.raw.prepare(sql).run(...params);
    return { changes: Number(result.changes), lastId: Number(result.lastInsertRowid) };
  }

  /**
   * 同步执行 BEGIN IMMEDIATE 事务。回调内不得 await：Node 单线程下事务因此不会与其他请求交错。
   */
  write<T>(fn: () => T): T {
    this.raw.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.raw.exec("COMMIT");
      return result;
    } catch (error) {
      this.raw.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.raw.close();
  }
}

/** SQLite RAISE(ABORT, msg) 的错误信息。 */
export function constraintMessage(error: unknown): string {
  return error instanceof Error ? error.message.replace(/^.*?:\s*/, "") : "";
}
