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
const threadPath = (threadId: string) => `/v1/threads/${threadId}`;
export const THREAD_PATH_RE = /^\/v1\/threads\/([^/]+)$/;

/**
 * A relay on this machine, reached by a Unix socket: `unix:<absolute path>`. A client is configured with it;
 * thread files name such a relay `local` (4), so a moved home folder keeps working.
 */
export const UNIX_RELAY_PREFIX = "unix:";

/** The socket path of a `unix:` relay address, or null for any other address. */
export function unixRelayPath(relay: string): string | null {
  if (!relay.startsWith(UNIX_RELAY_PREFIX)) return null;
  const path = relay.slice(UNIX_RELAY_PREFIX.length);
  return path.startsWith("/") && !path.includes(":") ? path : null;
}

/** An address a client can reach: one a thread file may hold, other than `local`, or a `unix:` address. */
export function isReachableRelay(relay: string): boolean {
  return unixRelayPath(relay) !== null || (relay !== LOCAL_RELAY && normalizeRelay(relay) === relay);
}

/** The WebSocket URL for a thread on a relay (5.1). A `unix:` relay gets Bun's `ws+unix://<path>:<request path>`. */
export function threadSocketUrl(relay: string, threadId: string): string {
  const unix = unixRelayPath(relay);
  if (unix) return `ws+unix://${unix}:${threadPath(threadId)}`;
  return relay.replace(/^http/, "ws") + threadPath(threadId);
}

/** Where to send an HTTP request to a relay: a URL, and the socket to send it over for a `unix:` relay. */
export function relayRequestTarget(relay: string, path: string): { url: string; unix?: string } {
  const unix = unixRelayPath(relay);
  return unix ? { url: `http://localhost${path}`, unix } : { url: `${relay}${path}` };
}
