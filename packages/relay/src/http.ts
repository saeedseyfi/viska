// The relay's HTTP surface: the thread WebSocket path (5.1), the invite endpoints (8.2) and a banner.
import {
  b64url,
  INVITE_PATH_RE,
  INVITES_DISABLED,
  INVITES_PATH,
  inviteInstructions,
  isThreadId,
  newId,
  nowRfc3339,
  parseCreateInvite,
  THREAD_PATH_RE,
  type CreateInviteResponse,
  type RedeemInviteResponse,
  VERSION,
} from "@viska/protocol";

export interface InviteRecord {
  data: Uint8Array;
  uses: number;
  expiresAt: number;
}

/** Where a relay keeps invites. Each call is atomic: the store reads, applies the rule, and writes in one step. */
export interface InviteStore {
  /** Stores an invite under an id the relay chose. Returns false when the relay holds too many unexpired ones. */
  insert(id: string, record: InviteRecord, now: number): Promise<boolean> | boolean;
  /** Applies `redeemInvite` to the stored record, writes back what it returns, and returns its data. */
  redeem(id: string, now: number): Promise<Uint8Array | null> | Uint8Array | null;
}

/**
 * One use of an invite (8.2): its data, and the record to keep (null deletes it).
 * Null when the invite is used up or expired; the store deletes it then too.
 */
export function redeemInvite(r: InviteRecord | null, now: number): { data: Uint8Array | null; keep: InviteRecord | null } {
  if (!r || r.expiresAt <= now || r.uses <= 0) return { data: null, keep: null };
  return { data: r.data, keep: r.uses > 1 ? { ...r, uses: r.uses - 1 } : null };
}

// Relays and invite links stay out of search engines. Not disallowed in robots.txt: a crawler must
// fetch a page to see that it may not index it.
const NOINDEX = { "x-robots-tag": "noindex, nofollow, noarchive" };
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NOINDEX } });
export const error = (status: number, code: string) => json(status, { error: { code } });
const text = (body: string) => new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", ...NOINDEX } });

/** A request for a thread's WebSocket: the host upgrades it and hands the connection to the thread's room. */
export interface Upgrade {
  threadId: string;
}

/**
 * Answers every relay request except a thread WebSocket, which it returns for the host to upgrade.
 * With no invite store the relay serves no invites, and refuses each invite request with 403 (8.2).
 */
export async function handleRequest(req: Request, invites: InviteStore | null, now = Date.now()): Promise<Response | Upgrade> {
  const url = new URL(req.url);
  const t = THREAD_PATH_RE.exec(url.pathname);
  if (t) {
    if (!isThreadId(t[1])) return error(404, "not_found");
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return error(426, "upgrade_required");
    return { threadId: t[1] };
  }
  if (url.pathname === "/" && req.method === "GET") return text(`Viska relay, protocol v${VERSION}\n`);
  if (!invites && (url.pathname === INVITES_PATH || INVITE_PATH_RE.test(url.pathname))) return error(403, INVITES_DISABLED);
  if (!invites) return error(404, "not_found");
  if (url.pathname === INVITES_PATH && req.method === "POST") {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return error(400, "bad_request");
    }
    const p = parseCreateInvite(body);
    if (!p) return error(400, "bad_request");
    const id = newId();
    const expiresAt = now + p.expiresIn * 1000;
    if (!(await invites.insert(id, { data: p.data, uses: p.uses, expiresAt }, now))) return error(429, "too_many_invites");
    return json(201, { id, expires_at: nowRfc3339(expiresAt) } satisfies CreateInviteResponse);
  }
  const m = INVITE_PATH_RE.exec(url.pathname);
  if (m && req.method === "POST") {
    const data = await invites.redeem(m[1]!, now);
    return data ? json(200, { data: b64url(data) } satisfies RedeemInviteResponse) : error(404, "not_found");
  }
  if (m && req.method === "GET") return text(inviteInstructions());
  return error(404, "not_found");
}
