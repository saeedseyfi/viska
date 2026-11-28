import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INVITES_PATH } from "@viska/protocol";
import { cleanup, memberPath as M, testDaemon, testRelay, tmp, until } from "./helpers";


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
    expect(inv.body.link).toStartWith(`${relay.url}${INVITES_PATH}/`);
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
    const got = await until(async () => {
      const x = await d2.api.get(M("review", "lina", "inbox") + "?after=0");
      return x.body.items.find((i: any) => i.kind === "message");
    });
    expect(got).toMatchObject({ id: s.body.id, from: saeed, text: "hej" });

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
    let relay2: ReturnType<typeof testRelay> | undefined;
    try {
      await d1.api.post("/v1/threads", { name: "t", relay: relay1.url, handle: "a" });
      const inv = await d1.api.post("/v1/threads/t/invites", { handle: "a" });
      await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "b" });
      await until(async () => (await d1.api.get(M("t", "a"))).body.present.length === 1);

      await relay1.stop();
      await until(async () => (await d1.api.get(M("t", "a"))).body.connected === false);
      relay2 = testRelay(port);
      await until(async () => (await d1.api.get(M("t", "a"))).body.present.length === 1, 10_000);
      const s = await d2.api.post(M("t", "b", "messages"), { text: "back" });
      expect(s.body.delivered_to.length).toBe(1);
    } finally {
      await d1.stop();
      await d2.stop();
      await relay1.stop();
      await relay2?.stop();
      cleanup(d1.home, d2.home, relay1.dir, ...(relay2 ? [relay2.dir] : []));
    }
  }, 20_000);
});
