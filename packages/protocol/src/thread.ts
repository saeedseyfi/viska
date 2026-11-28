// The thread file (4) and relay addresses (4, 5.1).
import { randomBytes } from "./crypto";
import { b64url, fromB64url } from "./encoding";
import { isName, isThreadId, newThreadId } from "./identity";
import { VERSION } from "./limits";

export interface ThreadFile {
  v: number;
  name: string;
  relay: string;
  thread_id: string;
  key: string;
}

export const LOCAL_RELAY = "local";

/** `local`, `https://<host>`, or `http://` for loopback hosts. Returns the normalized form or null. */
export function normalizeRelay(relay: unknown): string | null {
  if (relay === LOCAL_RELAY) return LOCAL_RELAY;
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

/** The path a client opens for a thread on a relay (5.1). */
export const threadPath = (threadId: string) => `/v1/threads/${threadId}`;
export const THREAD_PATH_RE = /^\/v1\/threads\/([^/]+)$/;

/** The WebSocket URL for a thread on a server or Cloudflare relay (5.1). */
export function threadSocketUrl(relay: string, threadId: string): string {
  return relay.replace(/^http/, "ws") + threadPath(threadId);
}
