import { sign, verify } from "./crypto";
import { b64url, fromB64url, utf8 } from "./encoding";
import { identityMatchesKey, isIdentity } from "./identity";
import { VERSION } from "./limits";

export const PING = "ping";
export const PONG = "pong";

export type RelayErrorCode = "bad_hello" | "thread_full" | "too_large";

export type Control =
  | { type: "challenge"; nonce: string }
  | { type: "hello"; v: number; identity: string; key: string; sig: string }
  | { type: "admitted"; present: string[] }
  | { type: "joined"; identity: string }
  | { type: "left"; identity: string }
  | { type: "delivered"; to: string[] }
  | { type: "error"; code: RelayErrorCode | string };

/** The bytes a hello signature covers: viska-hello-v1, LF, thread id, LF, nonce as received. */
const helloSigningBytes = (threadId: string, nonce: string): Uint8Array =>
  utf8(`viska-hello-v1\n${threadId}\n${nonce}`);

export function makeHello(
  threadId: string,
  nonce: string,
  identity: string,
  publicKey: Uint8Array,
  secretKey: Uint8Array,
): Control {
  return {
    type: "hello",
    v: VERSION,
    identity,
    key: b64url(publicKey),
    sig: b64url(sign(secretKey, helloSigningBytes(threadId, nonce))),
  };
}

/** The relay's admission check of section 5.2, step 3. */
export function checkHello(threadId: string, nonce: string, msg: unknown): string | null {
  if (typeof msg !== "object" || msg === null) return null;
  const h = msg as Record<string, unknown>;
  if (h.type !== "hello" || h.v !== VERSION || !isIdentity(h.identity)) return null;
  if (typeof h.key !== "string" || typeof h.sig !== "string") return null;
  try {
    const key = fromB64url(h.key);
    const sig = fromB64url(h.sig);
    if (!identityMatchesKey(h.identity, key)) return null;
    if (!verify(key, helloSigningBytes(threadId, nonce), sig)) return null;
    return h.identity;
  } catch {
    return null;
  }
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

/** What each control message must carry. Unknown fields are ignored (5.6). */
const SHAPES: Record<Control["type"], (m: Record<string, unknown>) => boolean> = {
  challenge: (m) => typeof m.nonce === "string",
  hello: (m) => typeof m.v === "number" && typeof m.identity === "string" && typeof m.key === "string" && typeof m.sig === "string",
  admitted: (m) => strings(m.present),
  joined: (m) => typeof m.identity === "string",
  left: (m) => typeof m.identity === "string",
  delivered: (m) => strings(m.to),
  error: (m) => typeof m.code === "string",
};

/** Parses a text frame as a control message of a known type. Returns null for anything else (5.6). */
export function parseControl(text: string): Control | null {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const m = v as Record<string, unknown>;
  const shape = SHAPES[m.type as Control["type"]];
  return typeof m.type === "string" && Object.hasOwn(SHAPES, m.type) && shape!(m) ? (m as Control) : null;
}
