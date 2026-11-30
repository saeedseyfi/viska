// File transfer, receiving side: a daemon receives from a scripted sender (protocol section 7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHUNK_SIZE, type ThreadFile } from "@viska/protocol";
import { cleanup, dropConnection, Layout, readThreadFile, sleep, STALL_MS, testDaemon, testRelay, until, type TestDaemon } from "./helpers";
import { randomData, ScriptedPeer } from "./peer";

const MiB = CHUNK_SIZE;

let relay: ReturnType<typeof testRelay>;
let d: TestDaemon;
let thread: ThreadFile;
let sam: ScriptedPeer;

const inbox = async () => (await d.api.get("/v1/threads/t/members/lina/inbox?after=0")).body.items as any[];
const filesDir = () => new Layout(d.home).member("t", "lina").files;
const storedFiles = () => (existsSync(filesDir()) ? readdirSync(filesDir()) : []);
const ackBody = (m: { header: { body: unknown } }) => m.header.body as { file: string; received: number; error?: string };

beforeEach(async () => {
  relay = testRelay();
  d = testDaemon(undefined, { transferStallMs: STALL_MS });
  await d.api.post("/v1/threads", { name: "t", relay: relay.url, handle: "lina" });
  thread = readThreadFile(d.home, "t");
  sam = await ScriptedPeer.join(relay.url, thread, "sam");
  await until(async () => (await d.api.get("/v1/threads/t/members/lina")).body.present.includes(sam.identity));
});

afterEach(async () => {
  sam.close();
  await d.stop();
  await relay.stop();
  cleanup(d.home, relay.dir);
});

describe("receiving files", () => {
  test("acknowledges each chunk and delivers the message when every file checks out", async () => {
    const data = randomData(2 * MiB + 1234);
    const { header, entries } = await sam.announce([{ data, name: "report.pdf" }], "results");
    await sam.sendFile(entries[0]!.id, data);
    await until(() => sam.acks().length === 3);
    expect(sam.acks().map((a) => ackBody(a))).toEqual([
      { file: entries[0]!.id, received: MiB },
      { file: entries[0]!.id, received: 2 * MiB },
      { file: entries[0]!.id, received: data.length },
    ]);
    const msg = await until(async () => (await inbox()).find((i) => i.kind === "message"));
    expect(msg).toMatchObject({ id: header.id, from: sam.identity, text: "results" });
    expect(msg.files).toEqual([{ name: "report.pdf", size: data.length, path: join(filesDir(), entries[0]!.id) }]);
    expect(Buffer.compare(readFileSync(msg.files[0].path), Buffer.from(data))).toBe(0);
    expect(storedFiles()).toEqual([entries[0]!.id]);
  });

  test("reports progress while a transfer runs", async () => {
    const data = randomData(3 * MiB);
    const { header, entries } = await sam.announce([{ data, name: "big.bin" }]);
    await sam.chunk(entries[0]!.id, 0, data.subarray(0, MiB));
    await until(() => sam.acks().length === 1);
    const t = (await d.api.get("/v1/threads/t/members/lina/transfers")).body.transfers;
    expect(t).toEqual([{ id: header.id, from: sam.identity, files: [{ name: "big.bin", size: 3 * MiB, received: MiB }] }]);
    await sam.chunk(entries[0]!.id, MiB, data.subarray(MiB, 2 * MiB));
    await sam.chunk(entries[0]!.id, 2 * MiB, data.subarray(2 * MiB));
    await until(async () => (await inbox()).some((i) => i.kind === "message"));
    expect((await d.api.get("/v1/threads/t/members/lina/transfers")).body.transfers).toEqual([]);
  });

  test("a message with several files arrives once all are complete", async () => {
    const a = randomData(MiB + 10);
    const b = randomData(500);
    const { entries } = await sam.announce([{ data: a, name: "a" }, { data: b, name: "b" }]);
    await sam.sendFile(entries[0]!.id, a);
    await sleep(100);
    expect((await inbox()).some((i) => i.kind === "message")).toBe(false);
    await sam.sendFile(entries[1]!.id, b);
    const msg = await until(async () => (await inbox()).find((i) => i.kind === "message"));
    expect(msg.files.map((f: any) => f.name)).toEqual(["a", "b"]);
  });

  test("a file of 0 bytes needs no chunks", async () => {
    const { header } = await sam.announce([{ data: new Uint8Array(), name: "empty" }]);
    const msg = await until(async () => (await inbox()).find((i) => i.kind === "message"));
    expect(msg.id).toBe(header.id);
    expect(readFileSync(msg.files[0].path).length).toBe(0);
  });

  test("a hash mismatch fails the transfer, acknowledges the error and deletes the partial file", async () => {
    const data = randomData(MiB + 100);
    const { header, entries } = await sam.announce([{ data, sha256: "00".repeat(32) }]);
    await sam.sendFile(entries[0]!.id, data);
    await until(() => sam.acks().some((a) => ackBody(a).error));
    expect(ackBody(sam.acks().at(-1)!)).toEqual({ file: entries[0]!.id, received: data.length, error: "hash_mismatch" });
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed).toMatchObject({ id: header.id, from: sam.identity, reason: "hash_mismatch" });
    expect((await inbox()).some((i) => i.kind === "message")).toBe(false);
    expect(storedFiles()).toEqual([]);
  });

  test("a receiver that cannot store files acknowledges storage for every file at once", async () => {
    // A plain file where the files folder belongs makes every write fail.
    rmSync(filesDir(), { recursive: true, force: true });
    writeFileSync(filesDir(), "");
    const { header, entries } = await sam.announce([{ data: randomData(10) }, { data: randomData(20) }]);
    await until(() => sam.acks().length === 2, STALL_MS);
    expect(sam.acks().map(ackBody).sort((x, y) => x.file.localeCompare(y.file))).toEqual(
      entries.map((e) => ({ file: e.id, received: 0, error: "storage" })).sort((x, y) => x.file.localeCompare(y.file)),
    );
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed).toMatchObject({ id: header.id, reason: "storage" });
  });

  test("a transfer with no chunk for the stall time fails as stalled", async () => {
    const data = randomData(2 * MiB);
    const { header, entries } = await sam.announce([{ data }]);
    await sam.chunk(entries[0]!.id, 0, data.subarray(0, MiB));
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"), STALL_MS + 3000);
    expect(failed).toMatchObject({ id: header.id, reason: "stalled" });
    await until(() => sam.acks().some((a) => ackBody(a).error === "stalled"));
    expect(storedFiles()).toEqual([]);
  });

  test("a transfer fails when the sender leaves", async () => {
    const data = randomData(2 * MiB);
    const { header, entries } = await sam.announce([{ data }]);
    await sam.chunk(entries[0]!.id, 0, data.subarray(0, MiB));
    await until(() => sam.acks().length === 1);
    sam.close();
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed).toMatchObject({ id: header.id, reason: "sender_left" });
    expect(storedFiles()).toEqual([]);
  });

  test("a transfer fails when the receiver's connection drops", async () => {
    const data = randomData(2 * MiB);
    const { header, entries } = await sam.announce([{ data }]);
    await sam.chunk(entries[0]!.id, 0, data.subarray(0, MiB));
    await until(() => sam.acks().length === 1);
    // Drop only the receiver's own connection; stopping the relay would also report the sender as left.
    dropConnection(d, "t", "lina");
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed).toMatchObject({ id: header.id, reason: "connection_lost" });
    expect(storedFiles()).toEqual([]);
  });

  test("chunks from another member, or for a file nobody announced, are ignored", async () => {
    const eve = await ScriptedPeer.join(relay.url, thread, "eve");
    try {
      const data = randomData(MiB + 7);
      const { entries } = await sam.announce([{ data }]);
      const id = entries[0]!.id;
      await eve.chunk(id, 0, randomData(MiB));
      await eve.chunk("AAAAAAAAAAAAAAAAAAAAAA", 0, randomData(10));
      await sleep(150);
      expect(sam.acks().length + eve.acks().length).toBe(0);
      await sam.sendFile(id, data);
      const msg = await until(async () => (await inbox()).find((i) => i.kind === "message"));
      expect(Buffer.compare(readFileSync(msg.files[0].path), Buffer.from(data))).toBe(0);
    } finally {
      eve.close();
    }
  });

  test("a chunk out of order fails the transfer", async () => {
    const data = randomData(2 * MiB);
    const { header, entries } = await sam.announce([{ data }]);
    await sam.chunk(entries[0]!.id, MiB, data.subarray(MiB));
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed).toMatchObject({ id: header.id, reason: "hash_mismatch" });
    await until(() => sam.acks().length === 1);
    expect(ackBody(sam.acks()[0]!)).toMatchObject({ received: 0, error: "hash_mismatch" });
    expect(storedFiles()).toEqual([]);
  });

  test("a chunk past the announced size fails the transfer", async () => {
    const data = randomData(100);
    const { entries } = await sam.announce([{ data }]);
    await sam.chunk(entries[0]!.id, 0, randomData(200));
    const failed = await until(async () => (await inbox()).find((i) => i.kind === "transfer_failed"));
    expect(failed.reason).toBe("hash_mismatch");
  });

  test("a files message repeated with the same id is accepted once", async () => {
    const data = randomData(10);
    const { header, entries } = await sam.announce([{ data }]);
    await sam.sendFile(entries[0]!.id, data);
    await until(async () => (await inbox()).some((i) => i.kind === "message"));
    await sam.sendHeader(header);
    await sam.sendFile(entries[0]!.id, data);
    await sleep(150);
    expect((await inbox()).filter((i) => i.kind === "message").length).toBe(1);
    // The first copy's chunk ack, then the repeat answered as a duplicate (7), and no ack for the repeated chunk.
    expect(sam.acks().map(ackBody)).toEqual([
      { file: entries[0]!.id, received: 10 },
      { file: entries[0]!.id, received: 0, error: "duplicate" },
    ]);
  });
});
