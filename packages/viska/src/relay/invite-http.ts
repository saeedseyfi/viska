// Invite endpoint pieces shared by the server relay and the Cloudflare relay (8.2). No runtime-specific imports.
import { fromB64url } from "../wire/encoding";
import { MAX_INVITE_DATA } from "../wire/thread";

export const INSTALL_URL = "https://github.com/saeedseyfi/viska/releases/latest/download/install.sh";
export const INVITE_PATH_RE = /^\/v1\/invites\/([A-Za-z0-9_-]{22})$/;
export const THREAD_PATH_RE = /^\/v1\/threads\/([^/]+)$/;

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

/** Checks a POST /v1/invites body. */
export function parseCreateInvite(b: any): { data: Uint8Array; uses: number; expiresIn: number } | null {
  const uses = b?.uses ?? 1;
  const expiresIn = b?.expires_in ?? 600;
  if (typeof b?.data !== "string" || !Number.isInteger(uses) || uses < 1 || uses > 100) return null;
  if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 604_800) return null;
  let data: Uint8Array;
  try {
    data = fromB64url(b.data);
  } catch {
    return null;
  }
  if (data.length === 0 || data.length > MAX_INVITE_DATA) return null;
  return { data, uses, expiresIn };
}

export const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
export const errorResponse = (status: number, code: string) => jsonResponse(status, { error: { code } });
export const textResponse = (text: string) => new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } });
