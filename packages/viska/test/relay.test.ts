import { describe, expect, test } from "bun:test";
import { LocalRelay } from "../src/relay/local";
import { RelayHub } from "../src/relay/hub";
import type { Transport } from "../src/daemon/transport";
import { generateKeypair, identityOf, makeHello, MAX_FRAME, parseControl, type Control, type Keypair } from "../src/wire";

const THREAD = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const tick = () => new Promise((r) => setTimeout(r, 5));

class TestClient {
  controls: Control[] = [];
  frames: Uint8Array[] = [];
  texts: string[] = [];
  closed = false;
  identity: string;

  constructor(
    public t: Transport,
    public kp: Keypair = generateKeypair(),
    handle = "a",
    autoHello = true,
  ) {
    this.identity = identityOf(handle, kp.publicKey);
    t.onText = (s) => {
      this.texts.push(s);
      const c = parseControl(s);
      if (!c) return;
      this.controls.push(c);
      if (c.type === "challenge" && autoHello) t.send(JSON.stringify(makeHello(THREAD, c.nonce, this.identity, kp.publicKey, kp.secretKey)));
    };
    t.onBinary = (b) => this.frames.push(b);
    t.onClose = () => (this.closed = true);
  }

  of<T extends Control["type"]>(type: T) {
    return this.controls.filter((c) => c.type === type) as Extract<Control, { type: T }>[];
  }
}

describe("relay", () => {
  test("admits, reports presence and forwards with a delivery report", async () => {
    const relay = new LocalRelay();
    const a = new TestClient(relay.dial(THREAD), undefined, "a");
    await tick();
    expect(a.of("admitted")).toEqual([{ type: "admitted", present: [] }]);
    const b = new TestClient(relay.dial(THREAD), undefined, "b");
    await tick();
    expect(b.of("admitted")[0]!.present).toEqual([a.identity]);
    expect(a.of("joined")).toEqual([{ type: "joined", identity: b.identity }]);

    a.t.send(new Uint8Array([1, 2, 3]));
    await tick();
    expect(b.frames).toEqual([new Uint8Array([1, 2, 3])]);
    expect(a.of("delivered")).toEqual([{ type: "delivered", to: [b.identity] }]);

    b.t.close();
    await tick();
    expect(a.of("left")).toEqual([{ type: "left", identity: b.identity }]);
  });

  test("rejects a bad hello", async () => {
    const relay = new LocalRelay();
    const c = new TestClient(relay.dial(THREAD), undefined, "a", false);
    await tick();
    c.t.send(JSON.stringify({ type: "hello", v: 1, identity: "a#aaaaaaaaaaaaaaaa", key: "x", sig: "y" }));
    await tick();
    expect(c.of("error")).toEqual([{ type: "error", code: "bad_hello" }]);
    expect(c.closed).toBe(true);
  });

  test("does not forward to or from a connection that is not admitted", async () => {
    const relay = new LocalRelay();
    const a = new TestClient(relay.dial(THREAD), undefined, "a");
    const silent = new TestClient(relay.dial(THREAD), undefined, "s", false);
    await tick();
    silent.t.send(new Uint8Array([9]));
    a.t.send(new Uint8Array([1]));
    await tick();
    expect(a.frames).toEqual([]);
    expect(silent.frames).toEqual([]);
    expect(a.of("delivered")).toEqual([{ type: "delivered", to: [] }]);
  });

  test("replaces an older connection of the same identity without presence events", async () => {
    const relay = new LocalRelay();
    const kp = generateKeypair();
    const a = new TestClient(relay.dial(THREAD), undefined, "a");
    const b1 = new TestClient(relay.dial(THREAD), kp, "b");
    await tick();
    const b2 = new TestClient(relay.dial(THREAD), kp, "b");
    await tick();
    expect(b1.closed).toBe(true);
    expect(b2.of("admitted")[0]!.present).toEqual([a.identity]);
    expect(a.of("joined").length).toBe(1);
    expect(a.of("left").length).toBe(0);
  });

  test("answers ping with pong", async () => {
    const relay = new LocalRelay();
    const a = new TestClient(relay.dial(THREAD));
    await tick();
    a.t.send("ping");
    await tick();
    expect(a.texts.at(-1)).toBe("pong");
  });

  test("closes on a frame that is too large", async () => {
    const relay = new LocalRelay();
    const a = new TestClient(relay.dial(THREAD));
    await tick();
    a.t.send(new Uint8Array(MAX_FRAME + 1));
    await tick();
    expect(a.of("error")).toEqual([{ type: "error", code: "too_large" }]);
    expect(a.closed).toBe(true);
  });

  test("admits at most 32 connections per thread", async () => {
    const relay = new LocalRelay();
    const clients = Array.from({ length: 33 }, (_, i) => new TestClient(relay.dial(THREAD), undefined, `c${i}`));
    await tick();
    await tick();
    expect(clients.filter((c) => c.of("admitted").length).length).toBe(32);
    expect(clients[32]!.of("error")).toEqual([{ type: "error", code: "thread_full" }]);
  });

  test("closes a connection with no hello in time", async () => {
    const hub = new RelayHub(20);
    let closed = "";
    hub.connect(THREAD, { send() {}, close: (_c, r) => (closed = r) });
    await new Promise((r) => setTimeout(r, 40));
    expect(closed).toBe("no hello");
    expect(hub.connectionCount()).toBe(0);
  });

  test("keeps threads apart", async () => {
    const relay = new LocalRelay();
    const a = new TestClient(relay.dial(THREAD), undefined, "a");
    const other = relay.dial("00000000-0000-4000-8000-000000000000");
    const o = new TestClient(other, undefined, "o");
    await tick();
    a.t.send(new Uint8Array([1]));
    await tick();
    expect(o.frames).toEqual([]);
  });
});
