import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, testDaemon, testRelay, tmp, until } from "./helpers";

const M = (t: string, h: string, leaf = "") => `/v1/threads/${t}/members/${h}${leaf ? "/" + leaf : ""}`;

describe("local threads", () => {
  const d = testDaemon();
  afterAll(async () => {
    await d.stop();
    cleanup(d.home);
  });

  test("guide and OpenAPI document", async () => {
    const g = await d.api.get("/");
    expect(g.status).toBe(200);
    expect(g.body).toContain("POST /v1/threads/{thread}/members/{handle}/messages");
    const o = await d.api.get("/v1/openapi.json");
    expect(o.body.openapi).toBe("3.1.0");
  });

  test("create, join, send and read", async () => {
    const a = await d.api.post("/v1/threads", { name: "pairing", relay: "local", handle: "planner" });
    expect(a.status).toBe(201);
    expect(a.body.member.identity).toMatch(/^planner#[a-z2-7]{16}$/);
    // Another agent on this machine joins the local thread by its name.
    const b = await d.api.post("/v1/threads", { name: "pairing", relay: "local", handle: "coder" });
    expect(b.status).toBe(201);
    await until(async () => (await d.api.get(M("pairing", "planner"))).body.present.length === 1);

    const s = await d.api.post(M("pairing", "planner", "messages"), { text: "check PR 12" });
    expect(s.status).toBe(200);
    expect(s.body.delivered_to).toEqual([b.body.member.identity]);

    const r = await until(async () => {
      const x = await d.api.get(M("pairing", "coder", "inbox"));
      return x.body.items.some((i: any) => i.kind === "message") && x;
    });
    const msg = r.body.items.find((i: any) => i.kind === "message");
    expect(msg).toMatchObject({ kind: "message", from: a.body.member.identity, text: "check PR 12", id: s.body.id });
    expect((await d.api.get(M("pairing", "coder", "inbox"))).body.items).toEqual([]);
    const all = await d.api.get(M("pairing", "coder", "inbox") + "?after=0");
    expect(all.body.items.length).toBeGreaterThanOrEqual(2);
    expect(all.body.items[0].kind).toBe("joined");

    const list = await d.api.get("/v1/threads");
    expect(list.body.threads[0]).toMatchObject({ name: "pairing", relay: "local" });
    expect(list.body.threads[0].members.length).toBe(2);
  });

  test("a read waits for a new item", async () => {
    const wait = d.api.get(M("pairing", "coder", "inbox") + "?wait=5");
    await Bun.sleep(100);
    await d.api.post(M("pairing", "planner", "messages"), { text: "second" });
    const r = await wait;
    expect(r.body.items.map((i: any) => i.text)).toEqual(["second"]);
  });

  test("a read with wait returns empty at the timeout", async () => {
    const t0 = Date.now();
    const r = await d.api.get(M("pairing", "coder", "inbox") + "?wait=1");
    expect(r.body.items).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(950);
  });

  test("errors", async () => {
    const unknown = await d.api.post("/v1/threads", { name: "x", relay: "local", handle: "a", colour: "red" });
    expect(unknown).toEqual({ status: 400, body: { error: { code: "bad_request", message: "colour: unknown field" } } });
    expect((await d.api.post("/v1/threads", { name: "Bad Name", relay: "local", handle: "a" })).body.error.code).toBe("bad_name");
    expect((await d.api.post("/v1/threads", "not json")).body.error.code).toBe("bad_request");
    expect((await d.api.get(M("nope", "a", "inbox"))).status).toBe(404);
    expect((await d.api.post("/v1/threads/pairing/members", { handle: "coder" })).body.error.code).toBe("member_exists");
    expect((await d.api.post("/v1/threads/pairing/invites", { handle: "coder" })).body.error.code).toBe("local_thread");
    expect((await d.api.post(M("pairing", "coder", "messages"), {})).body.error.code).toBe("bad_request");
    expect((await d.api.post(M("pairing", "coder", "messages"), { text: "x".repeat(16_385) })).status).toBe(413);
    expect((await d.api.post(M("pairing", "coder", "messages"), { files: ["/no/such/file"] })).body.error.code).toBe("file_not_found");
    expect((await d.api.get(M("pairing", "coder", "inbox") + "?limit=0")).body.error.code).toBe("bad_request");
    expect((await d.api.get(M("pairing", "coder", "inbox") + "?since=1")).body.error.code).toBe("bad_request");
  });

  test("leave and remove", async () => {
    expect((await d.api.del(M("pairing", "coder"))).status).toBe(204);
    expect((await d.api.get(M("pairing", "coder"))).status).toBe(404);
    expect((await d.api.del("/v1/threads/pairing")).status).toBe(204);
    expect((await d.api.get("/v1/threads")).body.threads).toEqual([]);
  });
});

describe("across machines through a server relay", () => {
  const relay = testRelay();
  const d1 = testDaemon();
  const d2 = testDaemon();
  const files = tmp("viska-f-");
  afterAll(async () => {
    await d1.stop();
    await d2.stop();
    await relay.stop();
    cleanup(d1.home, d2.home, relay.dir, files);
  });

  let saeed = "";
  let lina = "";

  test("create, invite and join", async () => {
    const c = await d1.api.post("/v1/threads", { name: "review", relay: relay.url, handle: "saeed" });
    expect(c.status).toBe(201);
    saeed = c.body.member.identity;
    const inv = await d1.api.post("/v1/threads/review/invites", { handle: "saeed" });
    expect(inv.status).toBe(201);
    expect(inv.body.link).toStartWith(`${relay.url}/v1/invites/`);
    expect(inv.body.link).toContain("#");

    const info = await fetch(inv.body.link.split("#")[0]);
    expect(await info.text()).toContain("viska start");

    const j = await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "lina" });
    expect(j.status).toBe(201);
    expect(j.body).toMatchObject({ name: "review", relay: relay.url });
    lina = j.body.member.identity;
    // The invite had one use.
    const again = await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "other" });
    expect(again.body.error.code).toBe("invite_not_found");

    await until(async () => (await d1.api.get(M("review", "saeed"))).body.present.includes(lina));
  });

  test("text both ways", async () => {
    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "hej" });
    expect(s.body.delivered_to).toEqual([lina]);
    const got = await d2.api.get(M("review", "lina", "inbox") + "?wait=5");
    const items = got.body.items.filter((i: any) => i.kind === "message");
    expect(items.length ? items : (await d2.api.get(M("review", "lina", "inbox") + "?wait=5")).body.items.filter((i: any) => i.kind === "message"))
      .toMatchObject([{ from: saeed, text: "hej" }]);

    const back = await d2.api.post(M("review", "lina", "messages"), { text: "hej själv" });
    expect(back.body.delivered_to).toEqual([saeed]);
    const r = await until(async () => {
      const x = await d1.api.get(M("review", "saeed", "inbox") + "?after=0");
      return x.body.items.find((i: any) => i.kind === "message");
    });
    expect(r).toMatchObject({ from: lina, text: "hej själv" });
  });

  test("files", async () => {
    const big = join(files, "report.bin");
    const content = crypto.getRandomValues(new Uint8Array(65_536));
    const data = new Uint8Array(2_621_440 + 123);
    for (let o = 0; o < data.length; o += content.length) data.set(content.subarray(0, Math.min(content.length, data.length - o)), o);
    writeFileSync(big, data);
    const empty = join(files, "empty.txt");
    writeFileSync(empty, "");

    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "results", files: [big, empty] });
    expect(s.status).toBe(200);
    expect(s.body.delivered_to).toEqual([lina]);
    expect(s.body.files).toEqual([
      { name: "report.bin", size: data.length, received_by: [lina] },
      { name: "empty.txt", size: 0, received_by: [lina] },
    ]);

    const msg = await until(async () => {
      const x = await d2.api.get(M("review", "lina", "inbox") + "?after=0");
      return x.body.items.find((i: any) => i.kind === "message" && i.id === s.body.id);
    });
    expect(msg.text).toBe("results");
    expect(msg.files[0]).toMatchObject({ name: "report.bin", size: data.length });
    expect(msg.files[0].path).toStartWith(d2.home);
    expect(Buffer.compare(readFileSync(msg.files[0].path), Buffer.from(data))).toBe(0);
    expect(readFileSync(msg.files[1].path).length).toBe(0);
    expect(msg.files[1].media_type).toBe("text/plain");
    expect((await d2.api.get(M("review", "lina", "transfers"))).body.transfers).toEqual([]);
  });

  test("the daemon resumes members after a restart", async () => {
    await d2.restart();
    await until(async () => (await d2.api.get(M("review", "lina"))).body.connected === true);
    await until(async () => (await d1.api.get(M("review", "saeed"))).body.present.includes(lina));
    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "after restart" });
    expect(s.body.delivered_to).toEqual([lina]);
    const r = await until(async () => {
      const x = await d2.api.get(M("review", "lina", "inbox"));
      return x.body.items.find((i: any) => i.text === "after restart");
    });
    expect(r.from).toBe(saeed);
  });

  test("a sender with nobody connected gets an empty delivery report", async () => {
    await d2.api.del(M("review", "lina"));
    await until(async () => (await d1.api.get(M("review", "saeed"))).body.present.length === 0);
    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "anyone?" });
    expect(s.body.delivered_to).toEqual([]);
    const left = await d1.api.get(M("review", "saeed", "inbox") + "?after=0");
    expect(left.body.items.some((i: any) => i.kind === "left" && i.identity === lina)).toBe(true);
  });
});

describe("reconnecting", () => {
  test("members come back after the relay restarts", async () => {
    const relay1 = testRelay();
    const port = relay1.server.port;
    const d1 = testDaemon();
    const d2 = testDaemon();
    const url = relay1.url;
    await d1.api.post("/v1/threads", { name: "t", relay: url, handle: "a" });
    const inv = await d1.api.post("/v1/threads/t/invites", { handle: "a" });
    await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "b" });
    await until(async () => (await d1.api.get(M("t", "a"))).body.present.length === 1);

    await relay1.stop();
    await until(async () => (await d1.api.get(M("t", "a"))).body.connected === false);
    const relay2 = testRelay(port);
    await until(async () => (await d1.api.get(M("t", "a"))).body.present.length === 1, 10_000);
    const s = await d2.api.post(M("t", "b", "messages"), { text: "back" });
    expect(s.body.delivered_to.length).toBe(1);

    await d1.stop();
    await d2.stop();
    await relay2.stop();
    cleanup(d1.home, d2.home, relay1.dir, relay2.dir);
  }, 20_000);

  test("a send waits for a connection and times out", async () => {
    const d = testDaemon();
    // Nothing listens on this port.
    await d.api.post("/v1/threads", { name: "t", relay: "http://127.0.0.1:1", handle: "a" });
    const t0 = Date.now();
    const s = await d.api.post(M("t", "a", "messages"), { text: "x", timeout: 1 });
    expect(s.body.error.code).toBe("relay_unreachable");
    expect(Date.now() - t0).toBeLessThan(3000);
    await d.stop();
    cleanup(d.home);
  });
});
