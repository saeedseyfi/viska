import { sha256 } from "./crypto";
import { base32 } from "./encoding";

export const NAME_RE = /^[a-z0-9-]{1,32}$/;
export const IDENTITY_RE = /^[a-z0-9-]{1,32}#[a-z2-7]{16}$/;
export const THREAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const isName = (s: unknown): s is string => typeof s === "string" && NAME_RE.test(s);
export const isIdentity = (s: unknown): s is string => typeof s === "string" && IDENTITY_RE.test(s);
export const isThreadId = (s: unknown): s is string => typeof s === "string" && THREAD_ID_RE.test(s);

/** The first 16 characters of lowercase base32 of SHA-256 of the public key. */
export const suffixOf = (publicKey: Uint8Array): string => base32(sha256(publicKey)).slice(0, 16);

export function identityOf(handle: string, publicKey: Uint8Array): string {
  if (!isName(handle)) throw new Error(`bad handle: ${handle}`);
  return `${handle}#${suffixOf(publicKey)}`;
}

/** Whether a well-formed identity's suffix matches the key. */
export function identityMatchesKey(identity: string, publicKey: Uint8Array): boolean {
  return isIdentity(identity) && publicKey.length === 32 && identity.slice(-16) === suffixOf(publicKey);
}

export const handleOf = (identity: string): string => identity.slice(0, identity.indexOf("#"));

export function newThreadId(): string {
  return crypto.randomUUID().toLowerCase();
}
