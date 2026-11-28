// Receiving messages: the stateful checks of section 6.4, presence, and resending after a drop (6.5).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Transport } from "../src/daemon/transport";
import { LocalRelay } from "../src/relay/local";
import { b64url, generateKeypair, nowRfc3339, parseControl, sealMessage, type ThreadFile } from "../src/wire";
import { cleanup, sleep, testDaemon, testRelay, until, type TestDaemon } from "./helpers";
import { readDaemonKey, readThreadFile, ScriptedPeer } from "./peer";

describe("receive checks", () => {
  let relay: ReturnType<typeof testRelay>;
  let d: TestDaemon & { logs: string[] };
  let thread: ThreadFile;
  let sam: ScriptedPeer;
  let lina = "";

  const messages = async () =>
    ((await d.api.get("/v1/threads/t/members/lina/inbox?after=0")).body.items as any[]).filter((i) => i.kind === "message");
  const known = (): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(join(d.home, "known.json"), "utf8"));
    } catch {
      return {};
    }
  };

  beforeEach(async () => {
    relay = testRelay();
    d = testDaemon();
    lina = (await d.api.post("/v1/threads", { name: "t", relay: relay.url, handle: "lina" })).body.member.identity;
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

  test("a message id is accepted once, even sealed again", async () => {
    const { header, sent } = sam.text("once");
    await sent;
    await sam.sendHeader(header); // Same id, new nonce: a resend after a drop looks like this.
    await sam.text("next").sent;
    await until(async () => (await messages()).length === 2);
    await sleep(100);
    expect((await messages()).map((m) => m.text)).toEqual(["once", "next"]);
  });

  test("records a sender's key on the first message", async () => {
    expect(known()[sam.identity]).toBeUndefined();
    await sam.text("hi").sent;
    await until(async () => (await messages()).length === 1);
    expect(known()[sam.identity]).toBe(b64url(sam.kp.publicKey));
  });

  test("drops a message whose key differs from the recorded key", async () => {
    sam.close();
    await d.stop();
    // Record another key for sam's identity, as if an earlier sam had used it.
    writeFileSync(join(d.home, "known.json"), JSON.stringify({ [sam.identity]: b64url(generateKeypair().publicKey) }));
    await d.restart();
    sam.connect();
    await until(async () => (await d.api.get("/v1/threads/t/members/lina")).body.present.includes(sam.identity));
    await sam.text("forged?").sent;
    const kim = await ScriptedPeer.join(relay.url, thread, "kim");
    await kim.text("real").sent;
    await until(async () => (await messages()).length === 1);
    await sleep(100);
    expect((await messages()).map((m) => m.text)).toEqual(["real"]);
    expect(d.logs.some((l) => l.includes("key differs from the recorded key"))).toBe(true);
    kim.close();
  });

  test("drops a message that claims the member's own identity", async () => {
    const daemonKey = readDaemonKey(d.home);
    const h = sam.header("text", { text: "from myself?" }, { from: lina, key: b64url(daemonKey.publicKey) });
    await sam.sendRaw(sealMessage(sam.threadKey, h, new Uint8Array(), daemonKey.secretKey));
    await sam.text("control").sent;
    await until(async () => (await messages()).length === 1);
    expect((await messages())[0].text).toBe("control");
  });

  test("drops messages that are too old or of an unknown type, and ignores unknown fields", async () => {
    const old = nowRfc3339(Date.now() - 8 * 86_400_000);
    await sam.sendHeader(sam.header("text", { text: "old" }, { sent_at: old }));
    await sam.sendHeader(sam.header("poke" as never, { text: "unknown type" }));
    await sam.sendHeader({ ...sam.header("text", { text: "extra fields", colour: "red" }), mood: "good" } as never);
    await until(async () => (await messages()).length === 1);
    await sleep(100);
    expect((await messages()).map((m) => m.text)).toEqual(["extra fields"]);
  });

  test("reports who joins and leaves", async () => {
    const kim = await ScriptedPeer.join(relay.url, thread, "kim");
    kim.close();
    const items = await until(async () => {
      const all = (await d.api.get("/v1/threads/t/members/lina/inbox?after=0")).body.items as any[];
      return all.some((i) => i.kind === "left" && i.identity === kim.identity) && all;
    });
    expect(items.filter((i) => i.identity === kim.identity).map((i) => i.kind)).toEqual(["joined", "left"]);
  });
});

describe("joining from an invite", () => {
  test("records the inviter's key before connecting", async () => {
    const relay = testRelay();
    const d1 = testDaemon();
    const d2 = testDaemon();
    const saeed = (await d1.api.post("/v1/threads", { name: "t", relay: relay.url, handle: "saeed" })).body.member.identity;
    const link = (await d1.api.post("/v1/threads/t/invites", { handle: "saeed" })).body.link;
    await d2.api.post("/v1/threads", { invite: link, handle: "lina" });
    const known = JSON.parse(readFileSync(join(d2.home, "known.json"), "utf8"));
    expect(known[saeed]).toBe(b64url(readDaemonKey(d1.home).publicKey));
    await d1.stop();
    await d2.stop();
    await relay.stop();
    cleanup(d1.home, d2.home, relay.dir);
  });

  test("refuses an invite for a thread on another relay", async () => {
    // The relay in the link serves an invite whose thread names another relay.
    const relay = testRelay();
    const d1 = testDaemon();
    const d2 = testDaemon();
    await d1.api.post("/v1/threads", { name: "t", relay: relay.url, handle: "saeed" });
    const link: string = (await d1.api.post("/v1/threads/t/invites", { handle: "saeed" })).body.link;
    const elsewhere = link.replace("127.0.0.1", "localhost");
    const r = await d2.api.post("/v1/threads", { invite: elsewhere, handle: "lina" });
    expect(r.status).toBe(400);
    expect(r.body.error.message).toContain("another relay");
    await d1.stop();
    await d2.stop();
    await relay.stop();
    cleanup(d1.home, d2.home, relay.dir);
  });
});

describe("resending", () => {
  // A relay pipe that loses the first delivery report by dropping the connection right before it.
  function lossyDial(relay: LocalRelay) {
    let dropped = 0;
    return (_relay: string, threadId: string): Transport => {
      const inner = relay.dial(threadId);
      const w: Transport = {
        onText: () => {},
        onBinary: () => {},
        onClose: () => {},
        send: (x) => inner.send(x),
        close: () => inner.close(),
      };
      inner.onText = (s) => {
        if (parseControl(s)?.type === "delivered" && dropped === 0) {
          dropped++;
          inner.close();
          return;
        }
        w.onText(s);
      };
      inner.onBinary = (b) => w.onBinary(b);
      inner.onClose = () => w.onClose();
      return w;
    };
  }

  test("a message cut off by a drop is resent after reconnecting and received once", async () => {
    const d = testDaemon(undefined, { dialRemote: lossyDial(new LocalRelay()) });
    const relayUrl = "https://lossy.example";
    await d.api.post("/v1/threads", { name: "t", relay: relayUrl, handle: "a" });
    const b = (await d.api.post("/v1/threads/t/members", { handle: "b" })).body.identity;
    await until(async () => (await d.api.get("/v1/threads/t/members/a")).body.present.includes(b));

    const s = await d.api.post("/v1/threads/t/members/a/messages", { text: "only once", timeout: 10 });
    expect(s.status).toBe(200);
    expect(s.body.delivered_to).toEqual([b]);
    await sleep(200);
    const got = ((await d.api.get("/v1/threads/t/members/b/inbox?after=0")).body.items as any[]).filter((i) => i.kind === "message");
    expect(got.map((m) => [m.id, m.text])).toEqual([[s.body.id, "only once"]]);
    expect(d.logs.filter((l) => l.startsWith("a#") && l.endsWith("disconnected")).length).toBe(1);
    await d.stop();
    cleanup(d.home);
  }, 15_000);

  test("a send while the relay is down goes out once the member reconnects", async () => {
    const relay1 = testRelay();
    const port = relay1.server.port;
    const d = testDaemon();
    await d.api.post("/v1/threads", { name: "t", relay: relay1.url, handle: "a" });
    await until(async () => (await d.api.get("/v1/threads/t/members/a")).body.connected);
    await relay1.stop();
    await until(async () => !(await d.api.get("/v1/threads/t/members/a")).body.connected);
    const sending = d.api.post("/v1/threads/t/members/a/messages", { text: "later", timeout: 10 });
    await sleep(300);
    const relay2 = testRelay(port);
    const s = await sending;
    expect(s.status).toBe(200);
    expect(s.body.delivered_to).toEqual([]);
    await d.stop();
    await relay2.stop();
    cleanup(d.home, relay1.dir, relay2.dir);
  }, 20_000);
});
