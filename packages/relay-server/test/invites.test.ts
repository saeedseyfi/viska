import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteInviteStore } from "../src";

test("invites survive a restart and count their uses", () => {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  const path = join(dir, "invites.db");
  let s = new SqliteInviteStore(path);
  expect(s.create("a".repeat(22), new Uint8Array([1]), 2, Date.now() + 60_000)).toBe(true);
  expect(s.create("b".repeat(22), new Uint8Array([2]), 1, Date.now() - 1)).toBe(true);
  s.close();
  s = new SqliteInviteStore(path);
  expect(s.redeem("a".repeat(22))).toEqual(new Uint8Array([1]));
  expect(s.redeem("a".repeat(22))).toEqual(new Uint8Array([1]));
  expect(s.redeem("a".repeat(22))).toBeNull();
  expect(s.redeem("b".repeat(22))).toBeNull();
  s.close();
  rmSync(dir, { recursive: true });
});

test("a full store refuses new invites", () => {
  const dir = mkdtempSync(join(tmpdir(), "viska-inv-"));
  const s = new SqliteInviteStore(join(dir, "invites.db"), 1);
  expect(s.create("a".repeat(22), new Uint8Array([1]), 1, Date.now() + 60_000)).toBe(true);
  expect(s.create("b".repeat(22), new Uint8Array([1]), 1, Date.now() + 60_000)).toBe(false);
  s.close();
  rmSync(dir, { recursive: true });
});
