// Relay conformance over a real WebSocket. Runs against the Bun server relay, and against any
// other relay (such as `wrangler dev` for the Cloudflare relay) named by VISKA_TEST_RELAY.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  generateKeypair,
  HELLO_TIMEOUT_MS,
  identityOf,
  makeHello,
  MAX_CONNECTIONS,
  MAX_FRAME,
  parseControl,
  PING,
  PONG,
  threadSocketUrl,
  VERSION,
  type Control,
  type Keypair,
} from "@viska/protocol";
import { cleanup, memberPath as M, sleep, testDaemon, testRelay, tmp, until } from "./helpers";

const THREAD = crypto.randomUUID();

const targets: [string, () => { url: string; stop(): Promise<void> }][] = [
  [
    "server relay",
    () => {
      const r = testRelay();
      return { url: r.url, stop: async () => (await r.stop(), cleanup(r.dir)) };
    },
  ],
];
if (process.env.VISKA_TEST_RELAY) targets.push(["VISKA_TEST_RELAY", () => ({ url: process.env.VISKA_TEST_RELAY!, stop: async () => {} })]);

/** Every raw client's socket, closed after each test. */
const sockets: WebSocket[] = [];

function rawClient(url: string, thread: string, handle: string, hello = true, kp: Keypair = generateKeypair()) {
  const identity = identityOf(handle, kp.publicKey);
  const ws = new WebSocket(threadSocketUrl(url, thread));
  ws.binaryType = "arraybuffer";
  sockets.push(ws);
  const c = { ws, identity, controls: [] as Control[], texts: [] as string[], frames: [] as Uint8Array[], closed: false };
  ws.onmessage = (e) => {
    if (typeof e.data !== "string") return void c.frames.push(new Uint8Array(e.data));
    c.texts.push(e.data);
    const m = parseControl(e.data);
    if (!m) return;
    c.controls.push(m);
    if (m.type === "challenge" && hello) ws.send(JSON.stringify(makeHello(thread, m.nonce, identity, kp.publicKey, kp.secretKey)));
  };
  ws.onclose = () => (c.closed = true);
  return c;
}
const of = (c: { controls: Control[] }, t: string) => c.controls.filter((x) => x.type === t);

for (const [name, make] of targets) {
  describe(`conformance: ${name}`, () => {
    const relay = make();
    afterAll(() => relay.stop());
    afterEach(() => sockets.splice(0).forEach((ws) => ws.close()));

    test("wire: admission, forwarding, presence, keep-alive, errors", async () => {
      const a = rawClient(relay.url, THREAD, "a");
      await until(() => of(a, "admitted").length === 1);
      const b = rawClient(relay.url, THREAD, "b");
      await until(() => of(b, "admitted").length === 1);
      expect((of(b, "admitted")[0] as any).present).toEqual([a.identity]);
      await until(() => of(a, "joined").length === 1);

      a.ws.send(new Uint8Array([1, 2, 3]));
      await until(() => b.frames.length === 1 && of(a, "delivered").length === 1);
      expect((of(a, "delivered")[0] as any).to).toEqual([b.identity]);

      a.ws.send(PING);
      await until(() => a.texts.includes(PONG));

      const bad = rawClient(relay.url, THREAD, "x", false);
      await until(() => of(bad, "challenge").length === 1);
      bad.ws.send(JSON.stringify({ type: "hello", v: VERSION, identity: "x#aaaaaaaaaaaaaaaa", key: "AA", sig: "AA" }));
      await until(() => bad.closed);
      expect(of(bad, "error")).toEqual([{ type: "error", code: "bad_hello" }]);

      a.ws.send(new Uint8Array(MAX_FRAME + 1));
      await until(() => a.closed);
      expect(of(a, "error")).toEqual([{ type: "error", code: "too_large" }]);
      await until(() => of(b, "left").length === 1);
    }, 20_000);

    test("wire: a newer connection of an identity replaces the older, without presence events", async () => {
      const thread = crypto.randomUUID();
      const kp = generateKeypair();
      const a = rawClient(relay.url, thread, "a");
      await until(() => of(a, "admitted").length === 1);
      const b1 = rawClient(relay.url, thread, "b", true, kp);
      await until(() => of(a, "joined").length === 1);
      const b2 = rawClient(relay.url, thread, "b", true, kp);
      await until(() => b1.closed && of(b2, "admitted").length === 1);
      expect((of(b2, "admitted")[0] as any).present).toEqual([a.identity]);
      a.ws.send(new Uint8Array([1]));
      await until(() => of(a, "delivered").length === 1);
      expect((of(a, "delivered")[0] as any).to).toEqual([b2.identity]);
      await until(() => b2.frames.length === 1);
      expect(b1.frames).toEqual([]);
      expect(of(a, "joined").length).toBe(1);
      expect(of(a, "left").length).toBe(0);
    }, 20_000);

    test(`wire: a thread admits at most ${MAX_CONNECTIONS} connections`, async () => {
      const thread = crypto.randomUUID();
      const clients: ReturnType<typeof rawClient>[] = [];
      for (let i = 0; i < MAX_CONNECTIONS; i++) clients.push(rawClient(relay.url, thread, `c${i}`));
      await until(() => clients.every((c) => of(c, "admitted").length === 1), 15_000);
      const extra = rawClient(relay.url, thread, "extra");
      await until(() => extra.closed);
      expect(of(extra, "error")).toEqual([{ type: "error", code: "thread_full" }]);
    }, 20_000);

    // Local workerd (wrangler dev) does not deliver a close sent from an alarm handler; set
    // VISKA_TEST_SKIP_HELLO_TIMEOUT=1 there and check this case on a deployed relay.
    const skipTimeout = name !== "server relay" && process.env.VISKA_TEST_SKIP_HELLO_TIMEOUT === "1";
    test.skipIf(skipTimeout)("a connection without a hello is closed after 10 s", async () => {
      const s = rawClient(relay.url, crypto.randomUUID(), "s", false);
      await until(() => of(s, "challenge").length === 1);
      await sleep(HELLO_TIMEOUT_MS - 1000);
      expect(s.closed).toBe(false);
      await until(() => s.closed, 4000);
    }, 20_000);

    test("daemons: invite, text, files", async () => {
      const d1 = testDaemon();
      const d2 = testDaemon();
      const dir = tmp("viska-cf-");
      try {
        const c = await d1.api.post("/v1/threads", { name: "review", relay: relay.url, handle: "saeed" });
        expect(c.status).toBe(201);
        const inv = await d1.api.post("/v1/threads/review/invites", { handle: "saeed", uses: 2 });
        expect(inv.status).toBe(201);
        const j = await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "lina" });
        expect(j.status).toBe(201);
        const j2 = await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "kim" });
        expect(j2.status).toBe(201);
        expect((await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "x" })).body.error.code).toBe("invite_not_found");
        await until(async () => (await d1.api.get(M("review", "saeed"))).body.present.length === 2, 10_000);

        const f = join(dir, "data.bin");
        const data = crypto.getRandomValues(new Uint8Array(65_536));
        const big = new Uint8Array(3_000_000);
        for (let o = 0; o < big.length; o += data.length) big.set(data.subarray(0, Math.min(data.length, big.length - o)), o);
        writeFileSync(f, big);
        const s = await d1.api.post(M("review", "saeed", "messages"), { text: "results", files: [f] });
        expect(s.status).toBe(200);
        expect(s.body.delivered_to.sort()).toEqual([j.body.member.identity, j2.body.member.identity].sort());
        expect(s.body.files[0].received_by.length).toBe(2);
        for (const h of ["lina", "kim"]) {
          const msg = await until(async () => (await d2.api.get(M("review", h, "inbox") + "?after=0")).body.items.find((i: any) => i.id === s.body.id));
          expect(Buffer.compare(readFileSync(msg.files[0].path), Buffer.from(big))).toBe(0);
        }
      } finally {
        await d1.stop();
        await d2.stop();
        cleanup(d1.home, d2.home, dir);
      }
    }, 30_000);
  });
}
