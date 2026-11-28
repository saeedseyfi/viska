import { open, randomBytes, seal } from "./crypto";
import { b64url, fromB64url, fromUtf8, utf8 } from "./encoding";
import { identityMatchesKey, isIdentity, isName, isThreadId, newThreadId } from "./identity";
import { VERSION } from "./message";

export interface ThreadFile {
  v: number;
  name: string;
  relay: string;
  thread_id: string;
  key: string;
}

export const MAX_INVITE_DATA = 4096;

/** `local`, `https://<host>`, or `http://` for loopback hosts. Returns the normalized form or null. */
export function normalizeRelay(relay: unknown): string | null {
  if (relay === "local") return "local";
  if (typeof relay !== "string") return null;
  let u: URL;
  try {
    u = new URL(relay);
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return null;
  if (u.protocol === "https:") return `https://${u.host}`;
  if (u.protocol === "http:" && isLoopback(u.hostname)) return `http://${u.host}`;
  return null;
}

const isLoopback = (h: string) => h === "localhost" || h === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(h);

export function newThreadFile(name: string, relay: string): ThreadFile {
  return { v: VERSION, name, relay, thread_id: newThreadId(), key: b64url(randomBytes(32)) };
}

export function parseThreadFile(raw: unknown): ThreadFile | null {
  if (typeof raw !== "object" || raw === null) return null;
  const t = raw as Record<string, unknown>;
  if (t.v !== VERSION || !isName(t.name) || !isThreadId(t.thread_id) || typeof t.key !== "string") return null;
  const relay = normalizeRelay(t.relay);
  if (!relay) return null;
  try {
    if (fromB64url(t.key).length !== 32) return null;
  } catch {
    return null;
  }
  return { v: VERSION, name: t.name, relay, thread_id: t.thread_id, key: t.key };
}

/** Relay URL to open a WebSocket for a thread, section 5.1. */
export function threadSocketUrl(relay: string, threadId: string): string {
  return relay.replace(/^http/, "ws") + `/v1/threads/${threadId}`;
}

export interface InvitePlaintext {
  v: number;
  thread: ThreadFile;
  inviter: { identity: string; key: string };
}

export function sealInvite(secret: Uint8Array, invite: InvitePlaintext, nonce?: Uint8Array): Uint8Array {
  const data = seal(secret, utf8(JSON.stringify(invite)), nonce);
  if (data.length > MAX_INVITE_DATA) throw new Error("invite too large");
  return data;
}

export function openInvite(secret: Uint8Array, data: Uint8Array): InvitePlaintext | null {
  const pt = open(secret, data);
  if (!pt) return null;
  try {
    const v = JSON.parse(fromUtf8(pt));
    if (v?.v !== VERSION) return null;
    const thread = parseThreadFile(v.thread);
    const inv = v.inviter;
    if (!thread || !isIdentity(inv?.identity) || typeof inv?.key !== "string") return null;
    if (!identityMatchesKey(inv.identity, fromB64url(inv.key))) return null;
    return { v: VERSION, thread, inviter: { identity: inv.identity, key: inv.key } };
  } catch {
    return null;
  }
}

/** https://<relay host>/v1/invites/<invite id>#<invite secret> */
export function inviteLink(relay: string, inviteId: string, secret: Uint8Array): string {
  return `${relay}/v1/invites/${inviteId}#${b64url(secret)}`;
}

export function parseInviteLink(link: string): { relay: string; id: string; secret: Uint8Array } | null {
  const m = /^(https?:\/\/[^/#?]+)\/v1\/invites\/([A-Za-z0-9_-]{22})#([A-Za-z0-9_-]{43})$/.exec(link);
  if (!m) return null;
  const relay = normalizeRelay(m[1]);
  if (!relay || relay === "local") return null;
  try {
    const secret = fromB64url(m[3]!);
    if (secret.length !== 32 || fromB64url(m[2]!).length !== 16) return null;
    return { relay, id: m[2]!, secret };
  } catch {
    return null;
  }
}
