import { Database } from "bun:sqlite";
import type { HostEntry } from "@anyone-tools/hosts-list";

export interface SiteRow {
  domain: string;
  address: string;
  firstSeen: number;
  lastListed: number;
  removed: boolean;
}

export interface CheckRow {
  domain: string;
  at: number;
  up: boolean;
  ms: number | null;
  httpStatus: number | null;
}

export class StatusDb {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sites (
        domain TEXT PRIMARY KEY, address TEXT NOT NULL,
        first_seen INTEGER NOT NULL, last_listed INTEGER NOT NULL, removed INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS checks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, domain TEXT NOT NULL, at INTEGER NOT NULL,
        up INTEGER NOT NULL, ms INTEGER, http_status INTEGER
      );
      CREATE INDEX IF NOT EXISTS checks_at ON checks(at);
      CREATE INDEX IF NOT EXISTS checks_domain_at ON checks(domain, at);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  /**
   * Upserts the listed sites and marks every other site removed, by membership in `entries`.
   * Call only with a list verified this round; an empty list marks every site removed.
   */
  syncSites(entries: HostEntry[], at: number): void {
    const upsert = this.db.prepare(
      `INSERT INTO sites (domain, address, first_seen, last_listed, removed) VALUES (?1, ?2, ?3, ?3, 0)
       ON CONFLICT(domain) DO UPDATE SET address = ?2, last_listed = MAX(last_listed, ?3), removed = 0`,
    );
    const markRemoved = this.db.prepare("UPDATE sites SET removed = 1 WHERE domain NOT IN (SELECT value FROM json_each(?1))");
    this.db.transaction(() => {
      for (const e of entries) upsert.run(e.domain, e.address, at);
      markRemoved.run(JSON.stringify(entries.map((e) => e.domain)));
    })();
  }

  sites(): SiteRow[] {
    return this.db
      .query<{ domain: string; address: string; first_seen: number; last_listed: number; removed: number }, []>(
        "SELECT * FROM sites ORDER BY domain",
      )
      .all()
      .map((r) => ({
        domain: r.domain,
        address: r.address,
        firstSeen: r.first_seen,
        lastListed: r.last_listed,
        removed: r.removed === 1,
      }));
  }

  insertChecks(rows: CheckRow[]): void {
    const ins = this.db.prepare("INSERT INTO checks (domain, at, up, ms, http_status) VALUES (?, ?, ?, ?, ?)");
    this.db.transaction(() => {
      for (const r of rows) ins.run(r.domain, r.at, r.up ? 1 : 0, r.ms, r.httpStatus);
    })();
  }

  checksSince(since: number): CheckRow[] {
    return this.db
      .query<{ domain: string; at: number; up: number; ms: number | null; http_status: number | null }, [number]>(
        "SELECT domain, at, up, ms, http_status FROM checks WHERE at >= ? ORDER BY at",
      )
      .all(since)
      .map((r) => ({ domain: r.domain, at: r.at, up: r.up === 1, ms: r.ms, httpStatus: r.http_status }));
  }

  /** Deletes checks older than `before`, and removed sites last listed before it. */
  prune(before: number): void {
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM checks WHERE at < ?").run(before);
      this.db.prepare("DELETE FROM sites WHERE removed = 1 AND last_listed < ?").run(before);
    })();
  }

  getMeta(key: string): string | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key);
    return row?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT INTO meta (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2").run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
  }

  close(): void {
    this.db.close();
  }
}
