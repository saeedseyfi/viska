import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteInviteStore } from "../src";

const rec = (b: number, uses: number, expiresAt: number) => ({ data: new Uint8Array([b]), uses, expiresAt });
const A = "a".repeat(22);
const B = "b".repeat(22);

/** A temporary folder, deleted after `fn`. */
function inTmp(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A store, closed after `fn`. */
function withStore(path: string, fn: (s: SqliteInviteStore) => void, cap?: number) {
  const s = new SqliteInviteStore(path, cap);
  try {
    fn(s);
  } finally {
    s.close();
  }
}

test("invites survive a restart and count their uses", () =>
  inTmp((dir) => {
    const path = join(dir, "invites.db");
    const now = Date.now();
    withStore(path, (s) => expect(s.insert(A, rec(1, 2, now + 60_000), now)).toBe(true));
    withStore(path, (s) => {
      expect(s.redeem(A, now)).toEqual(new Uint8Array([1]));
      expect(s.redeem(A, now)).toEqual(new Uint8Array([1]));
      expect(s.redeem(A, now)).toBeNull();
    });
  }));

test("an expired invite is gone, and purge deletes it", () =>
  inTmp((dir) =>
    withStore(join(dir, "invites.db"), (s) => {
      const now = Date.now();
      s.insert(A, rec(1, 1, now + 1_000), now);
      s.insert(B, rec(2, 1, now + 1_000), now);
      expect(s.redeem(A, now + 1_000)).toBeNull();
      s.purge(now + 1_000);
      expect(s.redeem(B, now)).toBeNull();
    }),
  ));

test("a full store refuses new invites, and expired ones do not count", () =>
  inTmp((dir) => {
    const now = Date.now();
    withStore(
      join(dir, "full.db"),
      (s) => {
        expect(s.insert(A, rec(1, 1, now + 60_000), now)).toBe(true);
        expect(s.insert(B, rec(1, 1, now + 60_000), now)).toBe(false);
      },
      1,
    );
    withStore(
      join(dir, "expired.db"),
      (s) => {
        expect(s.insert(A, rec(1, 1, now - 1), now)).toBe(true);
        expect(s.insert(B, rec(1, 1, now + 60_000), now)).toBe(true);
      },
      1,
    );
  }));
