// File transfer, sending side: a daemon sends to scripted receivers (protocol section 7).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { CHUNK_SIZE, TRANSFER_WINDOW, type FileEntry, type ThreadFile } from "@viska/protocol";
import { cleanup, dropConnection, readThreadFile, sleep, STALL_MS, testDaemon, testRelay, tmp, until, type TestDaemon } from "./helpers";
import { randomData, ScriptedPeer } from "./peer";

const MiB = CHUNK_SIZE;

let relay: ReturnType<typeof testRelay>;
let d: TestDaemon;
let thread: ThreadFile;
let dir: string;
const peers: ScriptedPeer[] = [];

async function peer(handle: string) {
  const p = await ScriptedPeer.join(relay.url, thread, handle);
  peers.push(p);
  await until(async () => (await d.api.get("/v1/threads/t/members/saeed")).body.present.includes(p.identity));
  return p;
}

function file(name: string, size: number) {
  const data = randomData(size);
  const path = join(dir, name);
  writeFileSync(path, data);
  return { path, data };
}

const send = (files: string[], text = "files") =>
  d.api.post("/v1/threads/t/members/saeed/messages", { text, files }).then((r) => {
    if (r.status !== 200) throw new Error(JSON.stringify(r.body));
    return r.body as { id: string; delivered_to: string[]; files: { name: string; size: number; received_by: string[] }[] };
  });

const announced = (p: ScriptedPeer) => (p.of("files")[0]!.header.body as { files: FileEntry[] }).files;
const chunks = (p: ScriptedPeer) => p.of("chunk").length;

beforeEach(async () => {
  relay = testRelay();
  dir = tmp("viska-send-");
  d = testDaemon(undefined, { transferStallMs: STALL_MS });
  await d.api.post("/v1/threads", { name: "t", relay: relay.url, handle: "saeed" });
  thread = readThreadFile(d.home, "t");
});

afterEach(async () => {
  for (const p of peers.splice(0)) p.close();
  await d.stop();
  await relay.stop();
  cleanup(d.home, relay.dir, dir);
});

describe("sending files", () => {
  test(`keeps at most ${TRANSFER_WINDOW} chunks unacknowledged`, async () => {
    const lina = await peer("lina");
    const f = file("big.bin", 10 * MiB + 5);
    const result = send([f.path]);
    await until(() => chunks(lina) === TRANSFER_WINDOW);
    await sleep(300);
    expect(chunks(lina)).toBe(TRANSFER_WINDOW);

    const id = announced(lina)[0]!.id;
    await lina.ack(id, MiB);
    await until(() => chunks(lina) === 5);
    await sleep(200);
    expect(chunks(lina)).toBe(5);

    // A partial ack does not open the window for a chunk.
    await lina.ack(id, MiB + 10);
    await sleep(200);
    expect(chunks(lina)).toBe(5);

    lina.autoAck();
    for (let i = 1; i <= 5; i++) await lina.ack(id, i * MiB);
    const r = await result;
    expect(r.files).toEqual([{ name: "big.bin", size: f.data.length, received_by: [lina.identity] }]);
    expect(chunks(lina)).toBe(11);
    expect(lina.of("chunk").map((m) => (m.header.body as { offset: number }).offset)).toEqual(
      Array.from({ length: 11 }, (_, i) => i * MiB),
    );
    expect(Buffer.compare(Buffer.from(lina.assembled(id)), Buffer.from(f.data))).toBe(0);
  });

  test("sends several files in order and confirms each", async () => {
    const lina = await peer("lina");
    lina.autoAck();
    const a = file("a.bin", MiB + 1);
    const b = file("b.bin", 3);
    const r = await send([a.path, b.path]);
    expect(r.files.map((x) => x.received_by)).toEqual([[lina.identity], [lina.identity]]);
    const [ea, eb] = announced(lina);
    expect(Buffer.compare(Buffer.from(lina.assembled(ea!.id)), Buffer.from(a.data))).toBe(0);
    expect(Buffer.compare(Buffer.from(lina.assembled(eb!.id)), Buffer.from(b.data))).toBe(0);
    expect(eb!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  test("drops a receiver that acknowledges with an error", async () => {
    const lina = await peer("lina");
    lina.onMessage = (m) => {
      if (m.header.type === "chunk" && m.header.body.offset === 0) void lina.ack(m.header.body.file, 0, "storage");
    };
    const t0 = Date.now();
    const r = await send([file("x.bin", 6 * MiB).path]);
    expect(Date.now() - t0).toBeLessThan(STALL_MS);
    expect(r.delivered_to).toEqual([lina.identity]);
    expect(r.files[0]!.received_by).toEqual([]);
  });

  test("drops a receiver that acknowledges nothing for the stall time", async () => {
    const lina = await peer("lina");
    const t0 = Date.now();
    const r = await send([file("x.bin", 6 * MiB).path]);
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(STALL_MS);
    expect(took).toBeLessThan(STALL_MS + 2500);
    expect(r.files[0]!.received_by).toEqual([]);
    expect(chunks(lina)).toBe(TRANSFER_WINDOW);
  });

  test("drops a receiver that leaves", async () => {
    const lina = await peer("lina");
    const result = send([file("x.bin", 6 * MiB).path]);
    await until(() => chunks(lina) === TRANSFER_WINDOW);
    const t0 = Date.now();
    lina.close();
    const r = await result;
    expect(Date.now() - t0).toBeLessThan(STALL_MS);
    expect(r.files[0]!.received_by).toEqual([]);
  });

  test("a slow receiver holds the window until it is dropped; the fast one still completes", async () => {
    const fast = await peer("fast");
    const slow = await peer("slow");
    fast.autoAck();
    const t0 = Date.now();
    const result = send([file("x.bin", 8 * MiB).path]);
    await until(() => chunks(fast) === TRANSFER_WINDOW);
    await sleep(500);
    expect(chunks(fast)).toBe(TRANSFER_WINDOW);
    const r = await result;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(STALL_MS);
    expect(r.delivered_to.sort()).toEqual([fast.identity, slow.identity].sort());
    expect(r.files[0]!.received_by).toEqual([fast.identity]);
    expect(chunks(fast)).toBe(8);
  });

  test("ignores acks from members that are not receivers, and acks for other files", async () => {
    const lina = await peer("lina");
    lina.autoAck();
    let late: ScriptedPeer | undefined;
    lina.onMessage = (m) => {
      if (m.header.type !== "chunk") return;
      const { file: id, offset } = m.header.body;
      void lina.ack(id, offset + m.payload.length);
      // A member that joined after the files message is not a receiver.
      if (late) {
        void late.ack(id, 0, "hash_mismatch");
        void late.ack("AAAAAAAAAAAAAAAAAAAAAA", 5);
      }
    };
    const result = send([file("x.bin", 6 * MiB).path]);
    await until(() => chunks(lina) >= 1);
    late = await ScriptedPeer.join(relay.url, thread, "late");
    peers.push(late);
    const r = await result;
    expect(r.delivered_to).toEqual([lina.identity]);
    expect(r.files[0]!.received_by).toEqual([lina.identity]);
  });

  test("ends the transfer when the sender's own connection drops", async () => {
    const lina = await peer("lina");
    const result = send([file("x.bin", 6 * MiB).path]);
    await until(() => chunks(lina) === TRANSFER_WINDOW);
    const t0 = Date.now();
    dropConnection(d, "t", "saeed");
    const r = await result;
    expect(Date.now() - t0).toBeLessThan(STALL_MS);
    expect(r.files[0]!.received_by).toEqual([]);
  });

  test("with nobody connected, the files message reaches no one and returns at once", async () => {
    const r = await send([file("x.bin", 3 * MiB).path]);
    expect(r.delivered_to).toEqual([]);
    expect(r.files[0]!.received_by).toEqual([]);
  });

  test("rejects files over the limits and paths that are not absolute or not files", async () => {
    const tooMany = Array.from({ length: 101 }, (_, i) => file(`f${i}`, 1).path);
    const post = (files: string[]) => d.api.post("/v1/threads/t/members/saeed/messages", { files });
    expect((await post(tooMany)).body.error.code).toBe("too_large");
    expect((await post(["relative/path"])).body.error.code).toBe("bad_request");
    expect((await post([dir])).body.error.code).toBe("file_not_found");
  });
});
