// Sending across drops (6.5), with the relay hub in memory and a pipe that loses a delivery report.
import { expect, test } from "bun:test";
import { parseControl } from "@viska/protocol";
import { RelayHub } from "@viska/relay";
import { memoryPipePair, type Pipe, type PipeHandlers } from "@viska/transport";
import { cleanup, memberPath as M, sleep, testDaemon, until } from "../src/testing";

/** Dials the hub; the first delivery report is lost, as the pipe drops right before it. */
function lossyDial(hub: RelayHub) {
  let dropped = false;
  const dial = (_relay: string, threadId: string): Pipe => {
    const [client, relay] = memoryPipePair();
    hub.accept(threadId, relay);
    return {
      send: (f) => client.send(f),
      close: (c, r) => client.close(c, r),
      listen(h: PipeHandlers) {
        client.listen({
          frame(f) {
            if (!dropped && typeof f === "string" && parseControl(f)?.type === "delivered") {
              dropped = true;
              client.close();
              return;
            }
            h.frame(f);
          },
          close: h.close,
        });
      },
    };
  };
  return Object.assign(dial, { dropped: () => dropped });
}

test("a message cut off by a drop is resent after reconnecting and received once", async () => {
  const lossy = lossyDial(new RelayHub());
  const d = testDaemon(undefined, { dialers: { https: lossy } });
  try {
    await d.api.post("/v1/threads", { name: "t", relay: "https://lossy.example", handle: "a" });
    const b = (await d.api.post("/v1/threads/t/members", { handle: "b" })).body.identity;
    await until(async () => (await d.api.get(M("t", "a"))).body.present.includes(b));

    const s = await d.api.post(M("t", "a", "messages"), { text: "only once", timeout: 10 });
    expect(s.status).toBe(200);
    expect(s.body.delivered_to).toEqual([b]);
    expect(lossy.dropped()).toBe(true);
    const messages = async () => ((await d.api.get(M("t", "b", "inbox") + "?after=0")).body.items as any[]).filter((i) => i.kind === "message");
    await until(async () => (await messages()).length > 0);
    await sleep(200); // Time for a duplicate to show up.
    expect((await messages()).map((m) => [m.id, m.text])).toEqual([[s.body.id, "only once"]]);
  } finally {
    await d.stop();
    cleanup(d.home);
  }
}, 15_000);

test("a send with no relay connection fails after its timeout", async () => {
  const d = testDaemon();
  try {
    // Nothing listens on this port.
    await d.api.post("/v1/threads", { name: "t", relay: "http://127.0.0.1:1", handle: "a" });
    const t0 = Date.now();
    const s = await d.api.post(M("t", "a", "messages"), { text: "x", timeout: 1 });
    expect(s.body.error.code).toBe("relay_unreachable");
    expect(Date.now() - t0).toBeLessThan(3000);
  } finally {
    await d.stop();
    cleanup(d.home);
  }
});
