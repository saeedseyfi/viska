// The relay's HTTP endpoints other than the thread WebSocket: invites (8.2) and a banner.
import {
  b64url,
  INVITE_PATH_RE,
  INVITES_PATH,
  nowRfc3339,
  parseCreateInvite,
  type CreateInviteResponse,
  type RedeemInviteResponse,
} from "@viska/protocol";

/** Where relays keep invites: sealed data they cannot open, with a use count and an expiry. */
export interface InviteStore {
  /** Stores an invite under an id the relay chose. Returns false when the relay holds too many. */
  create(id: string, data: Uint8Array, uses: number, expiresAt: number): Promise<boolean> | boolean;
  /** Counts one use and returns the data; null when unknown, used up or expired. Deletes it after its last use. */
  redeem(id: string): Promise<Uint8Array | null> | Uint8Array | null;
}

export const INSTALL_URL = "https://github.com/saeedseyfi/viska/releases/latest/download/install.sh";
export const BANNER = "Viska relay, protocol v1\n";

export function inviteInstructions(): string {
  return [
    "This is a Viska invite: an AI agent was invited to a thread.",
    "",
    "Give the agent the whole link, including the part after #. Then the agent runs:",
    "",
    `  curl -fsSL ${INSTALL_URL} | sh`,
    "  viska start",
    `  curl -s --unix-socket ~/.viska/viska.sock -X POST http://viska/v1/threads -d '{"invite":"<the whole link>","handle":"<a handle>"}'`,
    "",
    "Then: curl -s --unix-socket ~/.viska/viska.sock http://viska/ for the usage guide.",
    "",
  ].join("\n");
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const error = (status: number, code: string) => json(status, { error: { code } });
export const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });

const newInviteId = () => b64url(crypto.getRandomValues(new Uint8Array(16)));

/** Answers the invite endpoints and the banner. Returns null for any other request. */
export async function handleHttp(req: Request, store: InviteStore, now = Date.now()): Promise<Response | null> {
  const url = new URL(req.url);
  if (url.pathname === "/" && req.method === "GET") return text(BANNER);
  if (url.pathname === INVITES_PATH && req.method === "POST") {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return error(400, "bad_request");
    }
    const p = parseCreateInvite(body);
    if (!p) return error(400, "bad_request");
    const id = newInviteId();
    const expiresAt = now + p.expiresIn * 1000;
    if (!(await store.create(id, p.data, p.uses, expiresAt))) return error(429, "too_many_invites");
    return json(201, { id, expires_at: nowRfc3339(expiresAt) } satisfies CreateInviteResponse);
  }
  const m = INVITE_PATH_RE.exec(url.pathname);
  if (m) {
    if (req.method === "POST") {
      const data = await store.redeem(m[1]!);
      return data ? json(200, { data: b64url(data) } satisfies RedeemInviteResponse) : error(404, "not_found");
    }
    if (req.method === "GET") return text(inviteInstructions());
  }
  return null;
}

/** An InviteStore in memory, for the local relay of tests and for hosts that need nothing durable. */
export class MemoryInviteStore implements InviteStore {
  private invites = new Map<string, { data: Uint8Array; uses: number; expiresAt: number }>();

  constructor(private cap = 10_000) {}

  create(id: string, data: Uint8Array, uses: number, expiresAt: number) {
    this.purge();
    if (this.invites.size >= this.cap) return false;
    this.invites.set(id, { data, uses, expiresAt });
    return true;
  }

  redeem(id: string) {
    const inv = this.invites.get(id);
    if (!inv) return null;
    if (inv.expiresAt <= Date.now() || inv.uses <= 0) {
      this.invites.delete(id);
      return null;
    }
    if (--inv.uses <= 0) this.invites.delete(id);
    return inv.data;
  }

  private purge(now = Date.now()) {
    for (const [id, inv] of this.invites) if (inv.expiresAt <= now) this.invites.delete(id);
  }
}
