// The local relay as the cli runs it: the server relay on a Unix socket in the daemon's home, with no invites.
// The daemon reaches it by its address, like any other relay.
import { afterAll, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { cleanup, memberPath as M, testLocalDaemon, until } from "./helpers";

describe("local relay on a Unix socket", () => {
  const d = testLocalDaemon();
  afterAll(async () => {
    await d.stop();
    cleanup(d.home);
  });

  test("two agents on one machine talk through it", async () => {
    const a = await d.api.post("/v1/threads", { name: "pairing", relay: "local", handle: "planner" });
    expect(a.status).toBe(201);
    expect(a.body.relay).toBe("local");
    // A second handle joins the thread by its name.
    const b = await d.api.post("/v1/threads", { name: "pairing", relay: "local", handle: "coder" });
    expect(b.status).toBe(201);
    await until(async () => (await d.api.get(M("pairing", "planner"))).body.present.includes(b.body.member.identity));
    const s = await d.api.post(M("pairing", "planner", "messages"), { text: "over the socket" });
    expect(s.body.delivered_to).toEqual([b.body.member.identity]);
    const items = async () => ((await d.api.get(M("pairing", "coder", "inbox") + "?after=0")).body.items as any[]).filter((i) => i.kind === "message");
    await until(async () => (await items()).length === 1);
    expect((await items())[0].text).toBe("over the socket");
  });

  test("the socket sits in the daemon's home, which only its OS user can open", () => {
    expect(statSync(join(d.home, "relay.sock")).isSocket()).toBe(true);
    expect(statSync(d.home).mode & 0o077).toBe(0);
  });

  test("the relay refuses invites, and the daemon passes the refusal on", async () => {
    const r = await d.api.post("/v1/threads/pairing/invites", { handle: "planner" });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("invites_disabled");
  });

  test("the relay answers invite requests with 403 invites_disabled", async () => {
    const res = await fetch("http://localhost/v1/invites", { method: "POST", body: "{}", unix: join(d.home, "relay.sock") } as RequestInit);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: { code: "invites_disabled" } });
  });

  test("members reconnect after a restart, and the socket comes back", async () => {
    await d.restart();
    await until(async () => (await d.api.get(M("pairing", "planner"))).body.present.length === 1);
    expect(statSync(join(d.home, "relay.sock")).isSocket()).toBe(true);
  });
});
