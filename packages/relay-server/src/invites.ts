// Invites of the server relay, in a SQLite file.
import { Database } from "bun:sqlite";
import { redeemInvite, type InviteRecord, type InviteStore } from "@viska/relay";

const MAX_STORED_INVITES = 10_000;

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

  insert(id: string, r: InviteRecord, now: number): boolean {
    this.purge(now);
    const { n } = this.db.query("SELECT COUNT(*) AS n FROM invites").get() as { n: number };
    if (n >= this.cap) return false;
    this.db.query("INSERT INTO invites (id, data, uses, expires_at) VALUES (?, ?, ?, ?)").run(id, r.data, r.uses, r.expiresAt);
    return true;
  }

  redeem(id: string, now: number): Uint8Array | null {
    return this.db.transaction(() => {
      const row = this.db.query("SELECT data, uses, expires_at FROM invites WHERE id = ?").get(id) as
        | { data: Uint8Array; uses: number; expires_at: number }
        | null;
      const { data, keep } = redeemInvite(row && { data: new Uint8Array(row.data), uses: row.uses, expiresAt: row.expires_at }, now);
      if (keep) this.db.query("UPDATE invites SET uses = ? WHERE id = ?").run(keep.uses, id);
      else this.db.query("DELETE FROM invites WHERE id = ?").run(id);
      return data;
    })();
  }

  /** Deletes expired invites (8.2: at their expiry). */
  purge(now: number): void {
    this.db.query("DELETE FROM invites WHERE expires_at <= ?").run(now);
  }

  close() {
    this.db.close();
  }
}
