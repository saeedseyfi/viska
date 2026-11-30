// Invites (8): content, relay endpoints and links.
import { open, seal } from "./crypto";
import { b64url, fromB64url, fromUtf8, utf8 } from "./encoding";
import { identityMatchesKey, isIdentity } from "./identity";
import { INVITE_EXPIRES_IN, INVITE_USES, MAX_INVITE_DATA, VERSION } from "./limits";
import { ID_PATTERN } from "./message";
import { normalizeRelay, parseThreadFile, type ThreadFile } from "./thread";

// ---- Content (8.1) ----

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

// ---- Relay endpoints (8.2) ----

export const INVITES_PATH = "/v1/invites";
/** The error code of a relay that serves no invites, with status 403, on every invite path (8.2). */
export const INVITES_DISABLED = "invites_disabled";
export const invitePath = (id: string) => `${INVITES_PATH}/${id}`;
export const INVITE_PATH_RE = new RegExp(`^${INVITES_PATH}/(${ID_PATTERN})$`);

/** Body of POST /v1/invites. */
export interface CreateInviteRequest {
  data: string;
  uses?: number;
  expires_in?: number;
}

/** 201 answer to POST /v1/invites. */
export interface CreateInviteResponse {
  id: string;
  expires_at: string;
}

/** 200 answer to POST /v1/invites/<id>. */
export interface RedeemInviteResponse {
  data: string;
}

/** Checks a POST /v1/invites body and applies the defaults. */
export function parseCreateInvite(b: unknown): { data: Uint8Array; uses: number; expiresIn: number } | null {
  if (typeof b !== "object" || b === null) return null;
  const r = b as Record<string, unknown>;
  const uses = r.uses ?? INVITE_USES.default;
  const expiresIn = r.expires_in ?? INVITE_EXPIRES_IN.default;
  if (typeof r.data !== "string") return null;
  if (!Number.isInteger(uses) || (uses as number) < INVITE_USES.min || (uses as number) > INVITE_USES.max) return null;
  if (!Number.isInteger(expiresIn) || (expiresIn as number) < INVITE_EXPIRES_IN.min || (expiresIn as number) > INVITE_EXPIRES_IN.max)
    return null;
  let data: Uint8Array;
  try {
    data = fromB64url(r.data);
  } catch {
    return null;
  }
  if (data.length === 0 || data.length > MAX_INVITE_DATA) return null;
  return { data, uses: uses as number, expiresIn: expiresIn as number };
}

// ---- Link (8.3) ----

/** https://<relay host>/v1/invites/<invite id>#<invite secret> */
export function inviteLink(relay: string, inviteId: string, secret: Uint8Array): string {
  return `${relay}${invitePath(inviteId)}#${b64url(secret)}`;
}

export function parseInviteLink(link: string): { relay: string; id: string; secret: Uint8Array } | null {
  const m = new RegExp(`^(https?://[^/#?]+)${INVITES_PATH}/(${ID_PATTERN})#([A-Za-z0-9_-]{43})$`).exec(link);
  if (!m) return null;
  const relay = normalizeRelay(m[1]);
  if (!relay) return null;
  try {
    const secret = fromB64url(m[3]!);
    if (secret.length !== 32 || fromB64url(m[2]!).length !== 16) return null;
    return { relay, id: m[2]!, secret };
  } catch {
    return null;
  }
}
