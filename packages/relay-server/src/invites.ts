// Invites of the server relay, in a SQLite file.
import { Database } from "bun:sqlite";
import type { InviteStore } from "@viska/relay";

export const MAX_STORED_INVITES = 10_000;

export class SqliteInviteStore implements InviteStore {
  private db: Database;

  constructor(
    path: string,
    private cap = MAX_STORED_INVITES,
  ) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, data BLOB NOT NULL, uses INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
  }

  purge(now = Date.now()) {
    this.db.query("DELETE FROM invites WHERE expires_at <= ? OR uses <= 0").run(now);
  }

  create(id: string, data: Uint8Array, uses: number, expiresAt: number): boolean {
    this.purge();
    const { n } = this.db.query("SELECT COUNT(*) AS n FROM invites").get() as { n: number };
    if (n >= this.cap) return false;
    this.db.query("INSERT INTO invites (id, data, uses, expires_at) VALUES (?, ?, ?, ?)").run(id, data, uses, expiresAt);
    return true;
  }

  redeem(id: string, now = Date.now()): Uint8Array | null {
    return this.db.transaction(() => {
      const row = this.db.query("SELECT data, uses, expires_at FROM invites WHERE id = ?").get(id) as
        | { data: Uint8Array; uses: number; expires_at: number }
        | null;
      if (!row) return null;
      if (row.expires_at <= now || row.uses <= 0) {
        this.db.query("DELETE FROM invites WHERE id = ?").run(id);
        return null;
      }
      if (row.uses <= 1) this.db.query("DELETE FROM invites WHERE id = ?").run(id);
      else this.db.query("UPDATE invites SET uses = uses - 1 WHERE id = ?").run(id);
      return new Uint8Array(row.data);
    })();
  }

  close() {
    this.db.close();
  }
}
