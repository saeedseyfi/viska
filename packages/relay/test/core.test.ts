import { describe, expect, test } from "bun:test";
import { generateKeypair, HELLO_TIMEOUT_MS, identityOf, makeHello, MAX_CONNECTIONS, MAX_FRAME, parseControl, PING, PONG, VERSION, type Control, type Keypair } from "@viska/protocol";
import { memoryPipePair, type Pipe } from "@viska/transport";
import { onOpen, RelayHub, sweep, type PeerState } from "../src";

/** Opens a pipe to the hub, as a client would. */
function dial(hub: RelayHub, thread: string): Pipe {
  const [client, server] = memoryPipePair();
  hub.accept(thread, server);
  return client;
}

const THREAD = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
/** Time for frames in flight to arrive; only before asserting that something did not happen. */
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(ok: () => boolean, ms = 2000) {
  for (const end = Date.now() + ms; !ok(); await tick()) if (Date.now() > end) throw new Error("timed out");
}

class TestClient {
  controls: Control[] = [];
  frames: Uint8Array[] = [];
  texts: string[] = [];
  closed = false;
  identity: string;

  constructor(
    public t: Pipe,
    public kp: Keypair = generateKeypair(),
    handle = "a",
    autoHello = true,
    thread = THREAD,
  ) {
    this.identity = identityOf(handle, kp.publicKey);
    t.listen({
      frame: (f) => {
        if (typeof f !== "string") return void this.frames.push(f);
        this.texts.push(f);
        const c = parseControl(f);
        if (!c) return;
        this.controls.push(c);
        if (c.type === "challenge" && autoHello) t.send(JSON.stringify(makeHello(thread, c.nonce, this.identity, kp.publicKey, kp.secretKey)));
      },
      close: () => (this.closed = true),
    });
  }

  of<T extends Control["type"]>(type: T) {
    return this.controls.filter((c) => c.type === type) as Extract<Control, { type: T }>[];
  }
}

describe("relay", () => {
  test("admits, reports presence and forwards with a delivery report", async () => {
    const relay = new RelayHub();
    const a = new TestClient(dial(relay, THREAD), undefined, "a");
    await until(() => a.of("admitted").length > 0);
    expect(a.of("admitted")).toEqual([{ type: "admitted", present: [] }]);
    const b = new TestClient(dial(relay, THREAD), undefined, "b");
    await until(() => b.of("admitted").length > 0 && a.of("joined").length > 0);
    expect(b.of("admitted")[0]!.present).toEqual([a.identity]);
    expect(a.of("joined")).toEqual([{ type: "joined", identity: b.identity }]);

    a.t.send(new Uint8Array([1, 2, 3]));
    await until(() => a.of("delivered").length > 0 && b.frames.length > 0);
    expect(b.frames).toEqual([new Uint8Array([1, 2, 3])]);
    expect(a.of("delivered")).toEqual([{ type: "delivered", to: [b.identity] }]);

    b.t.close();
    await until(() => a.of("left").length > 0);
    expect(a.of("left")).toEqual([{ type: "left", identity: b.identity }]);
  });

  test("rejects a bad hello", async () => {
    const relay = new RelayHub();
    const c = new TestClient(dial(relay, THREAD), undefined, "a", false);
    await until(() => c.of("challenge").length > 0);
    c.t.send(JSON.stringify({ type: "hello", v: VERSION, identity: "a#aaaaaaaaaaaaaaaa", key: "x", sig: "y" }));
    await until(() => c.closed);
    expect(c.of("error")).toEqual([{ type: "error", code: "bad_hello" }]);
  });

  test("does not forward to or from a connection that is not admitted", async () => {
    const relay = new RelayHub();
    const a = new TestClient(dial(relay, THREAD), undefined, "a");
    const silent = new TestClient(dial(relay, THREAD), undefined, "s", false);
    await until(() => a.of("admitted").length > 0 && silent.of("challenge").length > 0);
    silent.t.send(new Uint8Array([9]));
    a.t.send(new Uint8Array([1]));
    await until(() => a.of("delivered").length > 0);
    await tick();
    expect(a.frames).toEqual([]);
    expect(silent.frames).toEqual([]);
    expect(a.of("delivered")).toEqual([{ type: "delivered", to: [] }]);
  });

  test("replaces an older connection of the same identity without presence events", async () => {
    const relay = new RelayHub();
    const kp = generateKeypair();
    const a = new TestClient(dial(relay, THREAD), undefined, "a");
    const b1 = new TestClient(dial(relay, THREAD), kp, "b");
    await until(() => b1.of("admitted").length > 0 && a.of("joined").length > 0);
    const b2 = new TestClient(dial(relay, THREAD), kp, "b");
    await until(() => b1.closed && b2.of("admitted").length > 0);
    await tick();
    expect(b2.of("admitted")[0]!.present).toEqual([a.identity]);
    expect(a.of("joined").length).toBe(1);
    expect(a.of("left").length).toBe(0);
  });

  test("answers ping with pong", async () => {
    const relay = new RelayHub();
    const a = new TestClient(dial(relay, THREAD));
    await until(() => a.of("admitted").length > 0);
    a.t.send(PING);
    await until(() => a.texts.at(-1) === PONG);
  });

  test("closes on a frame that is too large", async () => {
    const relay = new RelayHub();
    const a = new TestClient(dial(relay, THREAD));
    await until(() => a.of("admitted").length > 0);
    a.t.send(new Uint8Array(MAX_FRAME + 1));
    await until(() => a.closed);
    expect(a.of("error")).toEqual([{ type: "error", code: "too_large" }]);
  });

  test(`admits at most ${MAX_CONNECTIONS} connections per thread`, async () => {
    const relay = new RelayHub();
    const clients = Array.from({ length: MAX_CONNECTIONS + 1 }, (_, i) => new TestClient(dial(relay, THREAD), undefined, `c${i}`));
    await until(() => clients.every((c) => c.of("admitted").length > 0 || c.closed));
    expect(clients.filter((c) => c.of("admitted").length).length).toBe(MAX_CONNECTIONS);
    expect(clients[MAX_CONNECTIONS]!.of("error")).toEqual([{ type: "error", code: "thread_full" }]);
  });

  test("sweep closes connections with no hello by their deadline, and reports the next one", () => {
    const fake = () => {
      let state = {} as PeerState;
      const p = {
        closedWith: "",
        get state() {
          return state;
        },
        setState: (s: PeerState) => void (state = s),
        send: () => true,
        close: (_c: number, r: string) => void (p.closedWith = r),
      };
      return p;
    };
    const early = fake();
    const late = fake();
    const room = { threadId: THREAD, peers: () => [early, late] };
    const gap = HELLO_TIMEOUT_MS / 2;
    expect(onOpen(early, 0)).toBe(HELLO_TIMEOUT_MS);
    onOpen(late, gap);
    expect(sweep(room, HELLO_TIMEOUT_MS - 1)).toBe(HELLO_TIMEOUT_MS);
    expect(early.closedWith).toBe("");
    expect(sweep(room, HELLO_TIMEOUT_MS)).toBe(gap + HELLO_TIMEOUT_MS);
    expect(early.closedWith).toBe("no hello");
    expect(late.closedWith).toBe("");
  });

  test("keeps threads apart", async () => {
    const relay = new RelayHub();
    const a = new TestClient(dial(relay, THREAD), undefined, "a");
    const OTHER = "00000000-0000-4000-8000-000000000000";
    const o = new TestClient(dial(relay, OTHER), undefined, "o", true, OTHER);
    await until(() => a.of("admitted").length > 0 && o.of("admitted").length > 0);
    a.t.send(new Uint8Array([1]));
    await until(() => a.of("delivered").length > 0);
    await tick();
    expect(o.frames).toEqual([]);
    expect(a.of("delivered")).toEqual([{ type: "delivered", to: [] }]);
  });
});
