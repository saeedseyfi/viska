import { describe, expect, test } from "bun:test";
import { b64url } from "@viska/protocol";
import { handleHttp, MemoryInviteStore } from "../src";

const R = "http://relay.test";
const post = (path: string, body?: unknown) =>
  new Request(R + path, { method: "POST", body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
const data = b64url(new Uint8Array([1, 2, 3]));

describe("invite endpoints", () => {
  test("create and redeem up to the use count", async () => {
    const store = new MemoryInviteStore();
    const c = await handleHttp(post("/v1/invites", { data, uses: 2 }), store);
    expect(c!.status).toBe(201);
    const { id, expires_at } = (await c!.json()) as { id: string; expires_at: string };
    expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(590_000);
    for (let i = 0; i < 2; i++) {
      const r = await handleHttp(post(`/v1/invites/${id}`), store);
      expect(await r!.json()).toEqual({ data });
    }
    expect((await handleHttp(post(`/v1/invites/${id}`), store))!.status).toBe(404);
  });

  test("an expired invite is gone", async () => {
    const store = new MemoryInviteStore();
    const c = await handleHttp(post("/v1/invites", { data, expires_in: 60 }), store, Date.now() - 61_000);
    const { id } = (await c!.json()) as { id: string };
    expect((await handleHttp(post(`/v1/invites/${id}`), store))!.status).toBe(404);
  });

  test("rejects bad bodies", async () => {
    const store = new MemoryInviteStore();
    for (const body of ["nope", { data: "!!" }, { data, uses: 0 }, { data, uses: 101 }, { data, expires_in: 59 }, { data, expires_in: 604_801 }, { data: "" }, { data: b64url(new Uint8Array(4097)) }])
      expect((await handleHttp(post("/v1/invites", body), store))!.status).toBe(400);
  });

  test("answers 429 beyond the store's cap", async () => {
    const store = new MemoryInviteStore(1);
    expect((await handleHttp(post("/v1/invites", { data }), store))!.status).toBe(201);
    expect((await handleHttp(post("/v1/invites", { data }), store))!.status).toBe(429);
  });

  test("GET on an invite gives instructions and counts no use", async () => {
    const store = new MemoryInviteStore();
    const { id } = (await (await handleHttp(post("/v1/invites", { data }), store))!.json()) as { id: string };
    const g = await handleHttp(new Request(`${R}/v1/invites/${id}`), store);
    expect(await g!.text()).toContain("viska start");
    expect((await handleHttp(post(`/v1/invites/${id}`), store))!.status).toBe(200);
  });

  test("other paths are not handled", async () => {
    expect(await handleHttp(new Request(`${R}/elsewhere`), new MemoryInviteStore())).toBeNull();
    expect(await (await handleHttp(new Request(`${R}/`), new MemoryInviteStore()))!.text()).toContain("Viska relay");
  });
});
