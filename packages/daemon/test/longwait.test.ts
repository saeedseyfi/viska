import { test, expect } from "bun:test";
import { testDaemon, cleanup } from "../src/testing";
test("a wait longer than Bun's default idle timeout holds", async () => {
  const d = testDaemon();
  await d.api.post("/v1/threads", { name: "t", relay: "local", handle: "a" });
  await d.api.post("/v1/threads", { name: "t", relay: "local", handle: "b" });
  await Bun.sleep(200);
  await d.api.get("/v1/threads/t/members/b/inbox");
  const t0 = Date.now();
  const r = await d.api.get("/v1/threads/t/members/b/inbox?wait=14");
  expect(r.status).toBe(200);
  expect(Date.now() - t0).toBeGreaterThan(13_500);
  await d.stop(); cleanup(d.home);
}, 20_000);
