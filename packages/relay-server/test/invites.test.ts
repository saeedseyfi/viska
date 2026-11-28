import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteInviteStore } from "../src";

const rec = (b: number, uses: number, expiresAt: number) => ({ data: new Uint8Array([b]), uses, expiresAt });

test("invites survive a restart and count their uses", () => {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  const path = join(dir, "invites.db");
  const now = Date.now();
  let s = new SqliteInviteStore(path);
  expect(s.insert("a".repeat(22), rec(1, 2, now + 60_000))).toBe(true);
  s.close();
  s = new SqliteInviteStore(path);
  expect(s.redeem("a".repeat(22), now)).toEqual(new Uint8Array([1]));
  expect(s.redeem("a".repeat(22), now)).toEqual(new Uint8Array([1]));
  expect(s.redeem("a".repeat(22), now)).toBeNull();
  s.close();
  rmSync(dir, { recursive: true });
});

test("an expired invite is gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  const s = new SqliteInviteStore(join(dir, "invites.db"));
  const now = Date.now();
  s.insert("b".repeat(22), rec(2, 1, now + 1_000));
  expect(s.redeem("b".repeat(22), now + 1_000)).toBeNull();
  s.close();
  rmSync(dir, { recursive: true });
});

test("a full store refuses new invites, and expired ones do not count", () => {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  const s = new SqliteInviteStore(join(dir, "invites.db"), 1);
  expect(s.insert("a".repeat(22), rec(1, 1, Date.now() + 60_000))).toBe(true);
  expect(s.insert("b".repeat(22), rec(1, 1, Date.now() + 60_000))).toBe(false);
  s.close();
  const s2 = new SqliteInviteStore(join(dir, "other.db"), 1);
  expect(s2.insert("a".repeat(22), rec(1, 1, Date.now() - 1))).toBe(true);
  expect(s2.insert("b".repeat(22), rec(1, 1, Date.now() + 60_000))).toBe(true);
  s2.close();
  rmSync(dir, { recursive: true });
});
