import { describe, expect, test } from "bun:test";
import { b64url, INVITE_EXPIRES_IN, INVITE_USES, MAX_INVITE_DATA } from "@viska/protocol";
import { handleRequest, redeemInvite, type InviteRecord, type InviteStore } from "../src";

/** The relay's invite rules over a Map, as a store would apply them. */
class MemoryInviteStore implements InviteStore {
  private invites = new Map<string, InviteRecord>();
  constructor(private cap = 10_000) {}
  insert(id: string, r: InviteRecord) {
    if (this.invites.size >= this.cap) return false;
    this.invites.set(id, r);
    return true;
  }
  redeem(id: string, now: number) {
    const { data, keep } = redeemInvite(this.invites.get(id) ?? null, now);
    if (keep) this.invites.set(id, keep);
    else this.invites.delete(id);
    return data;
  }
}
/** For requests that are not thread upgrades, which always get a Response. */
const handleHttp = (req: Request, store: InviteStore, now?: number) => handleRequest(req, store, now) as Promise<Response>;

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
    expect(Date.parse(expires_at) - Date.now()).toBeGreaterThan(INVITE_EXPIRES_IN.default * 1000 - 10_000);
    for (let i = 0; i < 2; i++) {
      const r = await handleHttp(post(`/v1/invites/${id}`), store);
      expect(await r!.json()).toEqual({ data });
    }
    expect((await handleHttp(post(`/v1/invites/${id}`), store))!.status).toBe(404);
  });

  test("an expired invite is gone", async () => {
    const store = new MemoryInviteStore();
    const c = await handleHttp(post("/v1/invites", { data, expires_in: INVITE_EXPIRES_IN.min }), store, Date.now() - INVITE_EXPIRES_IN.min * 1000 - 1);
    const { id } = (await c!.json()) as { id: string };
    expect((await handleHttp(post(`/v1/invites/${id}`), store))!.status).toBe(404);
  });

  test("rejects bad bodies", async () => {
    const store = new MemoryInviteStore();
    for (const body of [
      "nope",
      { data: "!!" },
      { data, uses: INVITE_USES.min - 1 },
      { data, uses: INVITE_USES.max + 1 },
      { data, expires_in: INVITE_EXPIRES_IN.min - 1 },
      { data, expires_in: INVITE_EXPIRES_IN.max + 1 },
      { data: "" },
      { data: b64url(new Uint8Array(MAX_INVITE_DATA + 1)) },
    ])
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

  test("other paths are 404, thread paths are upgrades", async () => {
    expect((await handleHttp(new Request(`${R}/elsewhere`), new MemoryInviteStore())).status).toBe(404);
    const thread = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
    expect(await handleRequest(new Request(`${R}/v1/threads/${thread}`, { headers: { upgrade: "websocket" } }), new MemoryInviteStore())).toEqual({ threadId: thread });
    expect((await handleHttp(new Request(`${R}/v1/threads/${thread}`), new MemoryInviteStore())).status).toBe(426);
    expect((await handleHttp(new Request(`${R}/v1/threads/nope`, { headers: { upgrade: "websocket" } }), new MemoryInviteStore())).status).toBe(404);
    expect(await (await handleHttp(new Request(`${R}/`), new MemoryInviteStore()))!.text()).toContain("Viska relay");
  });
});

test("every HTTP answer tells search engines not to index it", async () => {
  const store = new MemoryInviteStore();
  const created = await handleHttp(post("/v1/invites", { data }), store);
  const { id } = await created.clone().json();
  const answers = [
    await handleHttp(new Request(R + "/"), store),
    created,
    await handleHttp(new Request(`${R}/v1/invites/${id}`), store),
    await handleHttp(post(`/v1/invites/${id}`), store),
    await handleHttp(new Request(R + "/nope"), store),
  ];
  for (const r of answers) expect(r.headers.get("x-robots-tag")).toBe("noindex, nofollow, noarchive");
});
