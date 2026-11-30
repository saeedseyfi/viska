// Receiving files from several members (issue #19): file ids are chosen by the sender and seen by every
// member, so one member must not be able to replace or delete a file another member sent.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { MessageOf } from "@viska/protocol";
import { tmp } from "../src/testing";
import { IncomingFiles, type ReceivedFile } from "../src/transfer/incoming";

const ALICE = "alice#aaaaaaaaaaaaaaaa";
const MALLORY = "mallory#bbbbbbbbbbbbbbbb";
const FILE_ID = "AAAAAAAAAAAAAAAAAAAAAA";
const enc = new TextEncoder();
let seq = 0;

function files(from: string, id: string, bytes: Uint8Array): MessageOf<"files"> {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const header = { id: `msg${seq++}`.padEnd(22, "x"), from, type: "files", body: { text: "", files: [{ id, size: bytes.length, sha256 }] } };
  return { header, payload: new Uint8Array() } as unknown as MessageOf<"files">;
}

function chunk(from: string, file: string, offset: number, bytes: Uint8Array): MessageOf<"chunk"> {
  const header = { id: `chk${seq++}`.padEnd(22, "x"), from, type: "chunk", body: { file, offset } };
  return { header, payload: bytes } as unknown as MessageOf<"chunk">;
}

const dirs: string[] = [];
const open: IncomingFiles[] = [];
afterEach(() => {
  for (const i of open.splice(0)) i.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function receiver() {
  const dir = tmp("viska-in-");
  dirs.push(dir);
  const done: { from: string; files: ReceivedFile[] }[] = [];
  const failed: { from: string; reason: string }[] = [];
  const acks: { file: string; received: number; error?: string }[] = [];
  const logs: string[] = [];
  const incoming = new IncomingFiles(dir, {
    ack: (file, received, error) => acks.push({ file, received, ...(error && { error }) }),
    complete: (m, f) => done.push({ from: m.header.from, files: f }),
    failed: (m, reason) => failed.push({ from: m.header.from, reason }),
    log: (m) => logs.push(m),
  });
  open.push(incoming);
  return { incoming, done, failed, logs, acks };
}

function send(incoming: IncomingFiles, from: string, id: string, text: string) {
  const bytes = enc.encode(text);
  incoming.start(files(from, id, bytes));
  incoming.chunk(chunk(from, id, 0, bytes));
}

test("a member cannot replace another member's file by reusing its id", () => {
  const r = receiver();
  send(r.incoming, ALICE, FILE_ID, "alice's file");
  const alicePath = r.done[0]!.files[0]!.path;

  send(r.incoming, MALLORY, FILE_ID, "mallory evil!!!");

  expect(readFileSync(alicePath, "utf8")).toBe("alice's file");
  expect(r.done.map((d) => d.from)).toEqual([ALICE, MALLORY]);
  expect(r.done[1]!.files[0]!.path).not.toBe(alicePath);
  expect(readFileSync(r.done[1]!.files[0]!.path, "utf8")).toBe("mallory evil!!!");
});

test("a member cannot delete another member's file by failing a transfer that reuses its id", () => {
  const r = receiver();
  send(r.incoming, ALICE, FILE_ID, "alice's file");
  const alicePath = r.done[0]!.files[0]!.path;

  const bytes = enc.encode("mallory evil!!!");
  r.incoming.start(files(MALLORY, FILE_ID, bytes));
  r.incoming.chunk(chunk(MALLORY, FILE_ID, 5, bytes)); // wrong offset fails the transfer

  expect(r.failed).toEqual([{ from: MALLORY, reason: "hash_mismatch" }]);
  expect(readFileSync(alicePath, "utf8")).toBe("alice's file");
});

test("a member cannot disturb a transfer still arriving from another member", () => {
  const r = receiver();
  const aliceBytes = enc.encode("alice's file");
  r.incoming.start(files(ALICE, FILE_ID, aliceBytes));

  // Mallory announces the same id mid-transfer, and her chunk must not land in alice's file.
  const evil = enc.encode("mallory evil!!!");
  r.incoming.start(files(MALLORY, FILE_ID, evil));
  r.incoming.chunk(chunk(MALLORY, FILE_ID, 0, evil));
  r.incoming.chunk(chunk(ALICE, FILE_ID, 0, aliceBytes));

  const alice = r.done.find((d) => d.from === ALICE)!;
  expect(readFileSync(alice.files[0]!.path, "utf8")).toBe("alice's file");
  expect(r.failed).toEqual([]);
});

test("a sender cannot reuse its own file id to replace a file it sent before", () => {
  const r = receiver();
  send(r.incoming, ALICE, FILE_ID, "first");
  const path = r.done[0]!.files[0]!.path;

  send(r.incoming, ALICE, FILE_ID, "second");

  expect(r.done).toHaveLength(1);
  expect(readFileSync(path, "utf8")).toBe("first");
  expect(r.failed).toEqual([{ from: ALICE, reason: "id_in_use" }]);
  expect(r.acks.at(-1)).toEqual({ file: FILE_ID, received: 0, error: "id_in_use" });
});

test("a sender cannot reuse a file id that is still arriving", () => {
  const r = receiver();
  const first = enc.encode("first");
  r.incoming.start(files(ALICE, FILE_ID, first));
  r.incoming.start(files(ALICE, FILE_ID, enc.encode("second")));
  r.incoming.chunk(chunk(ALICE, FILE_ID, 0, first));

  expect(r.done).toHaveLength(1);
  expect(readFileSync(r.done[0]!.files[0]!.path, "utf8")).toBe("first");
  expect(r.failed).toEqual([{ from: ALICE, reason: "id_in_use" }]);
  expect(r.acks.filter((a) => a.error)).toEqual([{ file: FILE_ID, received: 0, error: "id_in_use" }]);
});

test("a failed transfer leaves no partial file and the id can be sent again", () => {
  const r = receiver();
  const bytes = enc.encode("alice's file");
  r.incoming.start(files(ALICE, FILE_ID, bytes));
  r.incoming.chunk(chunk(ALICE, FILE_ID, 3, bytes));
  expect(r.failed).toHaveLength(1);

  send(r.incoming, ALICE, FILE_ID, "alice's file");
  expect(r.done).toHaveLength(1);
  expect(existsSync(r.done[0]!.files[0]!.path)).toBe(true);
});
