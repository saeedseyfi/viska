import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_TEXT } from "@viska/protocol";
import { startDaemon } from "../src/run";
import { cleanup, Layout, memberPath as M, tmp, until } from "../src/testing";
import { hubDaemon as testDaemon } from "./hub";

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
    let settled = false;
    const wait = d.api.get(M("pairing", "coder", "inbox") + "?wait=5").finally(() => (settled = true));
    await Bun.sleep(300); // An empty read without waiting would have answered by now.
    expect(settled).toBe(false);
    await d.api.post(M("pairing", "planner", "messages"), { text: "second" });
    const r = await wait;
    expect(r.body.items.map((i: any) => i.text)).toEqual(["second"]);
  });

  test("the sender's log records what it sent, outside its inbox", async () => {
    const coder = (await d.api.get(M("pairing", "coder"))).body.identity;
    const file = join(tmp("viska-f-"), "notes.txt");
    writeFileSync(file, "hello");
    await d.api.get(M("pairing", "planner", "inbox")); // Mark what reached the planner so far as read.
    let woken = false;
    const waiting = d.api.get(M("pairing", "planner", "inbox") + "?wait=2").finally(() => (woken = true));
    const s = await d.api.post(M("pairing", "planner", "messages"), { text: "see notes", files: [file] });
    expect(s.status).toBe(200);
    await Bun.sleep(300);
    expect(woken).toBe(false); // Its own send is not news to the sender.
    expect((await waiting).body.items).toEqual([]);

    const log = readFileSync(new Layout(d.home).member("pairing", "planner").log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(log.at(-1)).toMatchObject({
      kind: "sent",
      id: s.body.id,
      text: "see notes",
      delivered_to: [coder],
      files: [{ name: "notes.txt", media_type: "text/plain", size: 5, path: file, received_by: [coder] }],
    });
    expect(log.filter((e) => e.kind === "sent").map((e) => e.text)).toEqual(["check PR 12", "second", "see notes"]);
    const seqs = log.map((e) => e.seq);
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    const inbox = (await d.api.get(M("pairing", "planner", "inbox") + "?after=0")).body.items;
    expect(inbox.some((i: any) => i.kind === "sent" || i.id === s.body.id)).toBe(false);
    // The coder reads it, so later tests start from an empty inbox.
    await until(async () => (await d.api.get(M("pairing", "coder", "inbox"))).body.items.some((i: any) => i.id === s.body.id));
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
    expect((await d.api.post("/v1/threads", { name: "pairing", relay: "https://relay.example", handle: "x" })).body.error.code).toBe(
      "thread_exists",
    );
    expect((await d.api.post("/v1/threads", { name: "x", relay: "elsewhere", handle: "a" })).body.error.code).toBe("bad_request");
    expect((await d.api.post(M("pairing", "coder", "messages"), {})).body.error.code).toBe("bad_request");
    expect((await d.api.post(M("pairing", "coder", "messages"), { text: "x".repeat(MAX_TEXT + 1) })).status).toBe(413);
    expect((await d.api.post(M("pairing", "coder", "messages"), { files: ["/no/such/file"] })).body.error.code).toBe("file_not_found");
    expect((await d.api.get(M("pairing", "coder", "inbox") + "?limit=0")).body.error.code).toBe("bad_request");
    expect((await d.api.get(M("pairing", "coder", "inbox") + "?since=1")).body.error.code).toBe("bad_request");
    expect((await d.api.get("/v1/threads/%E0/members/a")).body.error.code).toBe("bad_name");
  });

  test("leave and remove", async () => {
    expect((await d.api.del(M("pairing", "coder"))).status).toBe(204);
    expect((await d.api.get(M("pairing", "coder"))).status).toBe(404);
    expect((await d.api.del("/v1/threads/pairing")).status).toBe(204);
    expect((await d.api.get("/v1/threads")).body.threads).toEqual([]);
  });
});

test("a thread file that is not JSON is skipped at start", async () => {
  const d = testDaemon();
  try {
    await d.api.post("/v1/threads", { name: "good", relay: "local", handle: "a" });
    await d.stop();
    writeFileSync(new Layout(d.home).threadFile("broken"), "{not json");
    await d.restart();
    expect((await d.api.get("/v1/threads")).body.threads.map((t: any) => t.name)).toEqual(["good"]);
  } finally {
    await d.stop();
    cleanup(d.home);
  }
});

test("a key file that is not JSON stops the start and stays as it is", async () => {
  const home = tmp("viska-d-");
  try {
    const key = new Layout(home).init().key;
    writeFileSync(key, "{not json");
    expect(() => startDaemon({ home, log: () => {} })).toThrow();
    expect(readFileSync(key, "utf8")).toBe("{not json");
    expect(existsSync(new Layout(home).lock)).toBe(false);
    // With the bad file gone, the daemon starts.
    rmSync(key);
    const running = startDaemon({ home, log: () => {} });
    await running.stop();
  } finally {
    cleanup(home);
  }
});
