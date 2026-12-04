import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanup, Layout, memberPath as M, sleep, testDaemon, testRelay, tmp, until, type TestDaemon } from "./helpers";

// Catching up (network protocol 6.6): a member that was away asks for what it missed, and senders resend it.
describe("catching up after time away", () => {
  const relay = testRelay();
  const d1 = testDaemon();
  const d2 = testDaemon();
  const d3 = testDaemon();
  const files = tmp("viska-f-");
  afterAll(async () => {
    for (const d of [d1, d2, d3]) await d.stop();
    await relay.stop();
    cleanup(d1.home, d2.home, d3.home, relay.dir, files);
  });

  let saeed = "";
  let lina = "";

  const messages = async (d: TestDaemon, handle: string) =>
    (await d.api.get(M("review", handle, "inbox") + "?after=0")).body.items.filter((i: any) => i.kind === "message");
  const log = (d: TestDaemon, handle: string) =>
    readFileSync(new Layout(d.home).member("review", handle).log, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  const present = async (d: TestDaemon, handle: string, who: string) => (await d.api.get(M("review", handle))).body.present.includes(who);

  test("setup", async () => {
    saeed = (await d1.api.post("/v1/threads", { name: "review", relay: relay.url, handle: "saeed" })).body.member.identity;
    const inv = await d1.api.post("/v1/threads/review/invites", { handle: "saeed" });
    lina = (await d2.api.post("/v1/threads", { invite: inv.body.link, handle: "lina" })).body.member.identity;
    await until(() => present(d1, "saeed", lina));
  });

  test("a member that slept gets the text it missed when it comes back", async () => {
    await d2.running.stop();
    await until(async () => !(await present(d1, "saeed", lina)));
    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "while you slept" });
    expect(s.body.delivered_to).toEqual([]);

    await d2.restart();
    const got = await until(async () => (await messages(d2, "lina")).find((m: any) => m.id === s.body.id));
    expect(got).toMatchObject({ from: saeed, text: "while you slept" });
    expect(log(d1, "saeed").find((e) => e.kind === "resent" && e.id === s.body.id)).toMatchObject({ delivered_to: [lina] });
  });

  test("both ways, when the two were never online at the same time", async () => {
    await d2.running.stop();
    await until(async () => !(await present(d1, "saeed", lina)));
    const fromSaeed = await d1.api.post(M("review", "saeed", "messages"), { text: "from saeed" });
    await d1.running.stop();

    await d2.restart();
    // Lina asks while saeed is away; nobody answers yet.
    await until(async () => (await d2.api.get(M("review", "lina"))).body.connected);
    const fromLina = await d2.api.post(M("review", "lina", "messages"), { text: "from lina" });
    expect(fromLina.body.delivered_to).toEqual([]);

    // Saeed returns: he asks for lina's message, and lina, seeing him join, asks for his.
    await d1.restart();
    await until(async () => (await messages(d1, "saeed")).some((m: any) => m.id === fromLina.body.id));
    await until(async () => (await messages(d2, "lina")).some((m: any) => m.id === fromSaeed.body.id));
  });

  test("a message already received is not repeated in the inbox", async () => {
    await d2.restart();
    await until(() => present(d1, "saeed", lina));
    await sleep(500);
    const texts = (await messages(d2, "lina")).map((m: any) => m.text);
    expect(texts.filter((t: string) => t === "while you slept").length).toBe(1);
  });

  test("files missed while away arrive on return, and a changed file is not resent", async () => {
    const same = join(files, "report.txt");
    const changed = join(files, "draft.txt");
    writeFileSync(same, "final numbers");
    writeFileSync(changed, "first draft");
    await d2.running.stop();
    await until(async () => !(await present(d1, "saeed", lina)));
    const a = await d1.api.post(M("review", "saeed", "messages"), { text: "report", files: [same] });
    const b = await d1.api.post(M("review", "saeed", "messages"), { text: "draft", files: [changed] });
    expect(a.body.delivered_to).toEqual([]);
    writeFileSync(changed, "second draft");

    await d2.restart();
    const got = await until(async () => (await messages(d2, "lina")).find((m: any) => m.id === a.body.id));
    expect(readFileSync(got.files[0].path, "utf8")).toBe("final numbers");
    expect(got.files[0].name).toBe("report.txt");
    await sleep(500);
    expect((await messages(d2, "lina")).some((m: any) => m.id === b.body.id)).toBe(false);
  });

  test("a resent files message does not hold the sender up for members who have it", async () => {
    // A third member, who joins now and so is owed nothing from before.
    const inv = await d1.api.post("/v1/threads/review/invites", { handle: "saeed" });
    const omid = (await d3.api.post("/v1/threads", { invite: inv.body.link, handle: "omid" })).body.member.identity;
    await until(() => present(d1, "saeed", omid));
    await until(() => present(d2, "lina", omid));

    const f = join(files, "notes.txt");
    writeFileSync(f, "notes");
    await d2.running.stop();
    await until(async () => !(await present(d1, "saeed", lina)));
    const s = await d1.api.post(M("review", "saeed", "messages"), { text: "notes", files: [f] });
    expect(s.body.delivered_to).toEqual([omid]);

    const started = Date.now();
    await d2.restart();
    await until(async () => (await messages(d2, "lina")).some((m: any) => m.id === s.body.id));
    // Omid already holds it and answers the repeat as a duplicate, so the resend ends without a stall.
    const resent = await until(() => log(d1, "saeed").find((e) => e.kind === "resent" && e.id === s.body.id));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(resent.files[0].received_by).toEqual([lina]);
    expect((await messages(d3, "omid")).filter((m: any) => m.id === s.body.id).length).toBe(1);
    // Omid joined after the earlier messages, so none of them reached him.
    expect((await messages(d3, "omid")).map((m: any) => m.text)).toEqual(["notes"]);
  });
});
