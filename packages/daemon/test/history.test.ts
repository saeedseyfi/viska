import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ThreadHistory, Transcript, utcClock, type HistoryEntry } from "../src/history";
import { cleanup, memberPath as M, testDaemon, tmp, until } from "../src/testing";

const ME = "aaaaaaaaaaaaaaaa";
const LINA = "lina#bbbbbbbbbbbbbbbb";
const at = (s: number, day = 29) => `2026-11-${day}T08:41:${String(s).padStart(2, "0")}Z`;

describe("transcript", () => {
  test("one line per message, with sender, time, text and files", () => {
    const t = new Transcript(ME, utcClock);
    const entries: HistoryEntry[] = [
      { member: "saeed", seq: 1, kind: "joined", at: at(1), identity: LINA },
      { member: "saeed", seq: 2, kind: "message", at: at(2), id: "m1", from: LINA, sent_at: at(2), text: "logs?\nthe last hour" },
      {
        member: "saeed",
        seq: 3,
        kind: "sent",
        at: at(3),
        id: "m2",
        sent_at: at(3),
        text: "here",
        delivered_to: [LINA],
        files: [{ name: "doctor.log", size: 48213, path: "/home/saeed/doctor.log", received_by: [] }],
      },
      { member: "saeed", seq: 4, kind: "sent", at: at(4), id: "m3", sent_at: at(4), text: "anyone?", delivered_to: [] },
      { member: "saeed", seq: 5, kind: "transfer_failed", at: at(5), id: "m4", from: LINA, reason: "stalled" },
    ];
    expect(t.lines(entries)).toEqual([
      "2026-11-29",
      "08:41:01  lina  (joined)",
      "08:41:02  lina  logs?",
      "          the last hour",
      "08:41:03  saeed  here",
      "          file doctor.log, 47 KB, from /home/saeed/doctor.log, not received by lina",
      "08:41:04  saeed  anyone?",
      "          (reached no one)",
      "08:41:05  lina",
      "          files did not reach saeed: stalled",
    ]);
  });

  test("what two members on this machine both logged shows once", () => {
    const t = new Transcript(ME, utcClock);
    const lines = t.lines([
      { member: "coder", seq: 1, kind: "joined", at: at(1), identity: LINA },
      { member: "planner", seq: 1, kind: "joined", at: at(2), identity: LINA },
      { member: "coder", seq: 2, kind: "message", at: at(3), id: "m1", from: `planner#${ME}`, sent_at: at(3), text: "hi" },
      { member: "planner", seq: 2, kind: "sent", at: at(3), id: "m1", sent_at: at(3), text: "hi", delivered_to: [`coder#${ME}`, LINA] },
    ]);
    expect(lines).toEqual(["2026-11-29", "08:41:01  lina  (joined)", "08:41:03  planner  hi"]);
    // The same identity joining again later is news.
    expect(t.lines([{ member: "coder", seq: 3, kind: "joined", at: at(30), identity: LINA }])).toEqual(["08:41:30  lina  (joined)"]);
  });

  test("full identities when two share a handle, and a date line when the day changes", () => {
    const t = new Transcript(ME, utcClock);
    const lines = t.lines([
      { member: "lina", seq: 1, kind: "message", at: at(1), id: "m1", from: LINA, sent_at: at(1), text: "me too" },
      { member: "lina", seq: 2, kind: "sent", at: at(2, 30), id: "m2", sent_at: at(2, 30), text: "hello", delivered_to: [LINA] },
    ]);
    expect(lines).toEqual(["2026-11-29", `08:41:01  ${LINA}  me too`, "2026-11-30", `08:41:02  lina#${ME}  hello`]);
  });
});

describe("thread history", () => {
  const d = testDaemon();
  afterAll(async () => {
    await d.stop();
    cleanup(d.home);
  });

  test("merges every member's log on this machine and follows new entries", async () => {
    await d.api.post("/v1/threads", { name: "pairing", relay: "local", handle: "planner" });
    await d.api.post("/v1/threads/pairing/members", { handle: "coder" });
    await until(async () => (await d.api.get(M("pairing", "planner"))).body.present.length === 1);
    await d.api.post(M("pairing", "planner", "messages"), { text: "check PR 12" });

    const h = new ThreadHistory(d.home, "pairing");
    expect(h.exists()).toBe(true);
    expect(h.members().sort()).toEqual(["coder", "planner"]);
    const t = new Transcript(h.localSuffix(), utcClock);
    const stop = new AbortController();
    const seen: string[] = [];
    const following = (async () => {
      for await (const batch of h.follow({ signal: stop.signal, pollMs: 20 })) seen.push(...t.lines(batch));
    })();
    await until(() => seen.some((l) => l.endsWith("planner  check PR 12")));
    await d.api.post(M("pairing", "coder", "messages"), { text: "on it" });
    await until(() => seen.some((l) => l.endsWith("coder  on it")));
    stop.abort();
    await following;
    expect(seen.filter((l) => l.includes("check PR 12")).length).toBe(1);
    expect(seen.filter((l) => l.includes("on it")).length).toBe(1);

    // One member only.
    const only = new ThreadHistory(d.home, "pairing").next("coder");
    expect(new Set(only.map((e) => e.member))).toEqual(new Set(["coder"]));
  });

  test("a member's log stays readable after it leaves, and after the thread is removed", async () => {
    await d.api.post("/v1/threads", { name: "review", relay: "local", handle: "a" });
    await d.api.post("/v1/threads/review/members", { handle: "b" });
    await until(async () => (await d.api.get(M("review", "a"))).body.present.length === 1);
    await d.api.post(M("review", "a", "messages"), { text: "before b leaves" });
    await until(async () => (await d.api.get(M("review", "b", "inbox") + "?after=0")).body.items.some((i: any) => i.kind === "message"));

    const h = new ThreadHistory(d.home, "review");
    const t = new Transcript(h.localSuffix(), utcClock);
    const seen = t.lines(h.next());
    expect((await d.api.del(M("review", "b"))).status).toBe(204);
    await d.api.post(M("review", "a", "messages"), { text: "after b left" });
    seen.push(...t.lines(h.next()));
    // b's log moved to history; read on from where it was, not again from the start.
    expect(seen.filter((l) => l.includes("before b leaves")).length).toBe(1);
    expect(seen.some((l) => l.endsWith("b  (left)"))).toBe(true);
    expect(seen.some((l) => l.endsWith("a  after b left"))).toBe(true);

    // b joins again: a new stay with a new log; the kept one stays.
    await d.api.post("/v1/threads/review/members", { handle: "b" });
    expect((await d.api.get(M("review", "b", "inbox") + "?after=0")).body.items.some((i: any) => i.text === "before b leaves")).toBe(false);

    expect((await d.api.del("/v1/threads/review")).status).toBe(204);
    const after = new ThreadHistory(d.home, "review");
    expect(after.exists()).toBe(true);
    expect(after.members().sort()).toEqual(["a", "b"]);
    const texts = after.next().flatMap((e) => ("text" in e ? [e.text] : []));
    expect(texts).toContain("before b leaves");
    expect(texts).toContain("after b left");
    expect(after.next("b").every((e) => e.member === "b")).toBe(true);
  });

  test("a torn last line waits for the rest of it", () => {
    const home = tmp("viska-h-");
    const dir = join(home, "members", "t", "a");
    mkdirSync(dir, { recursive: true });
    const log = join(dir, "log.jsonl");
    const h = new ThreadHistory(home, "t");
    const line = JSON.stringify({ seq: 1, kind: "left", at: at(1), identity: LINA });
    appendFileSync(log, line.slice(0, 10));
    expect(h.next()).toEqual([]);
    appendFileSync(log, line.slice(10) + "\n");
    expect(h.next().map((e) => e.kind)).toEqual(["left"]);
    expect(new ThreadHistory(home, "missing").exists()).toBe(false);
    cleanup(home);
  });
});
