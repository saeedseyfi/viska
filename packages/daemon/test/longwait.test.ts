import { expect, test } from "bun:test";
import { cleanup, memberPath as M, until } from "../src/testing";
import { hubDaemon as testDaemon } from "./hub";

test("a wait longer than Bun's default idle timeout holds", async () => {
  const d = testDaemon();
  try {
    await d.api.post("/v1/threads", { name: "t", relay: "local", handle: "a" });
    await d.api.post("/v1/threads", { name: "t", relay: "local", handle: "b" });
    // Read the join of a, so the long read below has nothing to return.
    await until(async () => (await d.api.get(M("t", "b", "inbox"))).body.items.length > 0);
    const t0 = Date.now();
    const r = await d.api.get(M("t", "b", "inbox") + "?wait=14");
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual([]);
    expect(Date.now() - t0).toBeGreaterThan(13_500);
  } finally {
    await d.stop();
    cleanup(d.home);
  }
}, 20_000);
