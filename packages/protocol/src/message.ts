import { open, seal, sign, verify, SEAL_OVERHEAD } from "./crypto";
import { b64url, concat, fromB64url, fromUtf8, utf8 } from "./encoding";
import { identityMatchesKey, isIdentity, isThreadId } from "./identity";
import {
  CHUNK_SIZE,
  MAX_FILE_NAME,
  MAX_FILES,
  MAX_FILES_TOTAL,
  MAX_FRAME,
  MAX_FUTURE_MS,
  MAX_HEADER,
  MAX_PAST_MS,
  MAX_PAYLOAD,
  MAX_TEXT,
  VERSION,
} from "./limits";

const MSG_DOMAIN = utf8("viska-msg-v1\n");
/** A message, file or invite id: 16 random bytes in base64url (3). */
export const ID_PATTERN = "[A-Za-z0-9_-]{22}";
const ID_RE = new RegExp(`^${ID_PATTERN}$`);

const MESSAGE_TYPES = ["text", "files", "chunk", "ack", "sync"] as const;
export const ACK_ERRORS = ["hash_mismatch", "storage", "stalled", "duplicate"] as const;
export type AckError = (typeof ACK_ERRORS)[number];

export interface FileEntry {
  id: string;
  size: number;
  sha256: string;
  name?: string;
  media_type?: string;
}

export type Body =
  | { type: "text"; body: { text: string } }
  | { type: "files"; body: { text: string; files: FileEntry[] } }
  | { type: "chunk"; body: { file: string; offset: number } }
  | { type: "ack"; body: { file: string; received: number; error?: AckError } }
  | { type: "sync"; body: { since: string } };

export type Header = {
  v: number;
  id: string;
  thread: string;
  from: string;
  key: string;
  sent_at: string;
} & Body;

export interface Message {
  header: Header;
  payload: Uint8Array;
}

/** A message of one type. */
export type MessageOf<T extends Body["type"]> = { header: Header & Extract<Body, { type: T }>; payload: Uint8Array };

const isUint = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
function isId(s: unknown): s is string {
  if (typeof s !== "string" || !ID_RE.test(s)) return false;
  try {
    return fromB64url(s).length === 16;
  } catch {
    return false;
  }
}
const byteLength = (s: string) => utf8(s).length;

/** The member a message comes from. */
export interface Sender {
  identity: string;
  publicKey: Uint8Array;
}

/** A header for a new message from `sender` in a thread. */
export function newHeader(sender: Sender, threadId: string, msg: Body, now = Date.now()): Header {
  return {
    v: VERSION,
    id: newId(),
    thread: threadId,
    from: sender.identity,
    key: b64url(sender.publicKey),
    sent_at: nowRfc3339(now),
    ...msg,
  } as Header;
}

/** Builds the plaintext: signature, header length, header, payload. */
function encodePlaintext(header: Header, payload: Uint8Array, secretKey: Uint8Array): Uint8Array {
  const h = utf8(JSON.stringify(header));
  if (h.length > MAX_HEADER) throw new Error("header too large");
  if (payload.length > MAX_PAYLOAD) throw new Error("payload too large");
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, h.length, false);
  const signed = concat(len, h, payload);
  return concat(sign(secretKey, concat(MSG_DOMAIN, signed)), signed);
}

export function sealMessage(
  threadKey: Uint8Array,
  header: Header,
  payload: Uint8Array,
  secretKey: Uint8Array,
  nonce?: Uint8Array,
): Uint8Array {
  return seal(threadKey, encodePlaintext(header, payload, secretKey), nonce);
}

export type DropReason =
  | "unopenable"
  | "malformed"
  | "version"
  | "type"
  | "thread"
  | "suffix"
  | "signature"
  | "time";

/**
 * Opens a frame and applies the stateless checks of section 6.4.
 * The caller applies the stateful ones: recorded key, own identity, duplicate id.
 */
export function openMessage(
  threadKey: Uint8Array,
  threadId: string,
  frame: Uint8Array,
  now = Date.now(),
): { ok: true; message: Message } | { ok: false; reason: DropReason } {
  if (frame.length > MAX_FRAME || frame.length < SEAL_OVERHEAD) return { ok: false, reason: "unopenable" };
  const pt = open(threadKey, frame);
  if (!pt) return { ok: false, reason: "unopenable" };
  if (pt.length < 68) return { ok: false, reason: "malformed" };
  const sig = pt.subarray(0, 64);
  const hlen = new DataView(pt.buffer, pt.byteOffset + 64, 4).getUint32(0, false);
  if (hlen > MAX_HEADER || 68 + hlen > pt.length) return { ok: false, reason: "malformed" };
  const payload = pt.slice(68 + hlen);
  if (payload.length > MAX_PAYLOAD) return { ok: false, reason: "malformed" };

  let raw: unknown;
  try {
    raw = JSON.parse(fromUtf8(pt.subarray(68, 68 + hlen)));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { ok: false, reason: "malformed" };
  const h = raw as Record<string, unknown>;
  if (h.v !== VERSION) return { ok: false, reason: isUint(h.v) ? "version" : "malformed" };
  if (!MESSAGE_TYPES.includes(h.type as Body["type"])) return { ok: false, reason: "type" };
  if (!isId(h.id) || !isThreadId(h.thread) || !isIdentity(h.from) || typeof h.key !== "string" || typeof h.sent_at !== "string")
    return { ok: false, reason: "malformed" };
  if (h.thread !== threadId) return { ok: false, reason: "thread" };

  let key: Uint8Array;
  try {
    key = fromB64url(h.key);
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!identityMatchesKey(h.from, key)) return { ok: false, reason: "suffix" };
  if (!verify(key, concat(MSG_DOMAIN, pt.subarray(64)), sig)) return { ok: false, reason: "signature" };

  const sent = Date.parse(h.sent_at);
  if (!Number.isFinite(sent) || !/Z$/.test(h.sent_at)) return { ok: false, reason: "malformed" };
  if (sent < now - MAX_PAST_MS || sent > now + MAX_FUTURE_MS) return { ok: false, reason: "time" };

  const body = parseBody(h.type as Body["type"], h.body, payload);
  if (!body) return { ok: false, reason: "malformed" };

  const header = {
    v: VERSION,
    id: h.id,
    thread: h.thread,
    from: h.from,
    key: h.key,
    sent_at: h.sent_at,
    type: h.type,
    body,
  } as Header;
  return { ok: true, message: { header, payload } };
}

function parseBody(type: Body["type"], raw: unknown, payload: Uint8Array): Body["body"] | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const b = raw as Record<string, unknown>;
  if (type !== "chunk" && payload.length !== 0) return null;
  switch (type) {
    case "text": {
      if (typeof b.text !== "string" || byteLength(b.text) > MAX_TEXT) return null;
      return { text: b.text };
    }
    case "files": {
      const text = b.text === undefined ? "" : b.text;
      if (typeof text !== "string" || byteLength(text) > MAX_TEXT) return null;
      if (!Array.isArray(b.files) || b.files.length < 1 || b.files.length > MAX_FILES) return null;
      const files: FileEntry[] = [];
      const seen = new Set<string>();
      let total = 0;
      for (const f of b.files as unknown[]) {
        if (typeof f !== "object" || f === null) return null;
        const e = f as Record<string, unknown>;
        if (!isId(e.id) || seen.has(e.id) || !isUint(e.size) || typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256))
          return null;
        if (e.name !== undefined && (typeof e.name !== "string" || byteLength(e.name) > MAX_FILE_NAME)) return null;
        if (e.media_type !== undefined && typeof e.media_type !== "string") return null;
        seen.add(e.id);
        total += e.size;
        const entry: FileEntry = { id: e.id, size: e.size, sha256: e.sha256 };
        if (e.name !== undefined) entry.name = e.name as string;
        if (e.media_type !== undefined) entry.media_type = e.media_type as string;
        files.push(entry);
      }
      if (total > MAX_FILES_TOTAL) return null;
      return { text, files };
    }
    case "chunk": {
      if (!isId(b.file) || !isUint(b.offset) || payload.length < 1 || payload.length > CHUNK_SIZE) return null;
      return { file: b.file, offset: b.offset };
    }
    case "ack": {
      if (!isId(b.file) || !isUint(b.received)) return null;
      if (b.error !== undefined && !ACK_ERRORS.includes(b.error as AckError)) return null;
      return { file: b.file, received: b.received, ...(b.error !== undefined && { error: b.error as AckError }) };
    }
    case "sync": {
      if (typeof b.since !== "string" || !/Z$/.test(b.since) || !Number.isFinite(Date.parse(b.since))) return null;
      return { since: b.since };
    }
  }
}

export const newId = (): string => b64url(crypto.getRandomValues(new Uint8Array(16)));

/** RFC 3339 in UTC, second precision. */
export const nowRfc3339 = (now = Date.now()): string => new Date(now).toISOString().replace(/\.\d{3}Z$/, "Z");
