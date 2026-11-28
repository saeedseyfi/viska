import { describe, expect, test } from "bun:test";
import { memoryPipePair, dialWebSocket, type Frame } from "../src";

function record(p: ReturnType<typeof memoryPipePair>[0]) {
  const r = { frames: [] as Frame[], closes: [] as [number, string][] };
  p.listen({ frame: (f) => r.frames.push(f), close: (c, s) => r.closes.push([c, s]) });
  return r;
}
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(ok: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await tick();
  }
}

describe("memory pipe", () => {
  test("delivers frames in order, then the close on both ends", async () => {
    const [a, b] = memoryPipePair();
    const ra = record(a);
    const rb = record(b);
    a.send("one");
    a.send(new Uint8Array([2]));
    a.close(4000, "bye");
    a.send("after close");
    await until(() => ra.closes.length > 0 && rb.closes.length > 0);
    expect(rb.frames).toEqual(["one", new Uint8Array([2])]);
    expect(rb.closes).toEqual([[4000, "bye"]]);
    expect(ra.closes).toEqual([[4000, "bye"]]);
    expect(a.send("x") || b.send("x")).toBe(false);
  });

  test("queues what arrives before listen", async () => {
    const [a, b] = memoryPipePair();
    a.send("early");
    a.close();
    await tick(); // Let everything arrive before anyone listens.
    const rb = record(b);
    expect(rb.frames).toEqual(["early"]);
    expect(rb.closes.length).toBe(1);
  });

  test("copies bytes, so the sender may reuse its buffer", async () => {
    const [a, b] = memoryPipePair();
    const rb = record(b);
    const buf = new Uint8Array([1]);
    a.send(buf);
    buf[0] = 9;
    await until(() => rb.frames.length > 0);
    expect(rb.frames).toEqual([new Uint8Array([1])]);
  });
});

describe("websocket pipe", () => {
  test("talks to a WebSocket server and reports its close", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: {
        message(ws, m) {
          if (m === "bye") ws.close(4001, "done");
          else ws.send(m);
        },
      },
    });
    try {
      const p = dialWebSocket(`ws://127.0.0.1:${server.port}`);
      const r = record(p);
      p.send("hi");
      p.send(new Uint8Array([7]));
      p.send("bye");
      await until(() => r.closes.length > 0);
      expect(r.frames).toEqual(["hi", new Uint8Array([7])]);
      expect(r.closes).toEqual([[4001, "done"]]);
    } finally {
      server.stop(true);
    }
  });

  test("a refused connection closes the pipe", async () => {
    const p = dialWebSocket("ws://127.0.0.1:1");
    const r = record(p);
    await until(() => r.closes.length > 0);
    expect(r.closes.length).toBe(1);
    expect(p.send("x")).toBe(false);
  });
});
