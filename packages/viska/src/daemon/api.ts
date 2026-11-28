// The Local API: HTTP with JSON on the daemon's Unix socket.
import { utf8 } from "../wire/encoding";
import { isName } from "../wire/identity";
import { MAX_TEXT } from "../wire/message";
import type { Daemon } from "./daemon";
import { ApiError } from "./errors";
import { buildGuide, OPENAPI } from "./guide";

export interface Sender {
  send(
    daemon: Daemon,
    thread: string,
    handle: string,
    msg: { text?: string; files?: string[]; timeoutMs: number },
  ): Promise<unknown>;
  transfers(daemon: Daemon, thread: string, handle: string): unknown[];
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const errorResponse = (e: ApiError) => json(e.status, { error: { code: e.code, message: e.message } });
const MAX_WAIT_MS = 2_147_483_647;

type Field = "string" | "integer" | "string[]";
interface Spec {
  [name: string]: { type: Field; required?: boolean; name?: boolean; min?: number; max?: number };
}

/** Reads the body as JSON and checks it against a spec: unknown, missing or mistyped fields are errors. */
async function body(req: Request, spec: Spec): Promise<Record<string, any>> {
  let raw: unknown;
  try {
    raw = JSON.parse(await req.text());
  } catch {
    throw new ApiError("bad_request", "body: not valid JSON");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ApiError("bad_request", "body: not a JSON object");
  const b = raw as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!(k in spec)) throw new ApiError("bad_request", `${k}: unknown field`);
  for (const [k, s] of Object.entries(spec)) {
    const v = b[k];
    if (v === undefined) {
      if (s.required) throw new ApiError("bad_request", `${k}: missing`);
      continue;
    }
    if (s.type === "string" && typeof v !== "string") throw new ApiError("bad_request", `${k}: not a string`);
    if (s.type === "integer") {
      if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new ApiError("bad_request", `${k}: not an integer`);
      if ((s.min !== undefined && v < s.min) || (s.max !== undefined && v > s.max))
        throw new ApiError("bad_request", `${k}: out of range ${s.min ?? ""}..${s.max ?? ""}`);
    }
    if (s.type === "string[]" && (!Array.isArray(v) || v.some((x) => typeof x !== "string")))
      throw new ApiError("bad_request", `${k}: not an array of strings`);
    if (s.name && !isName(v)) throw new ApiError("bad_name", `${k}: use 1 to 32 characters from a-z, 0-9 and -`);
  }
  return b;
}

function queryInt(url: URL, name: string, min: number, max: number): number | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  if (!/^\d+$/.test(v)) throw new ApiError("bad_request", `${name}: not an integer`);
  const n = Number(v);
  if (n < min || n > max) throw new ApiError("bad_request", `${name}: out of range ${min}..${max}`);
  return n;
}

export function createHandler(daemon: Daemon, sender: Sender) {
  const guide = buildGuide();

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const m = req.method;

    if (parts.length === 0 && m === "GET") return new Response(guide, { headers: { "content-type": "text/plain; charset=utf-8" } });
    if (parts[0] !== "v1") throw new ApiError("not_found", `no endpoint ${url.pathname}; GET / lists them`);
    if (parts.length === 2 && parts[1] === "openapi.json" && m === "GET") return json(200, OPENAPI);
    if (parts[1] !== "threads") throw new ApiError("not_found", `no endpoint ${url.pathname}; GET / lists them`);

    const [, , thread, sub, handle, leaf] = parts;
    for (const [label, v] of [["thread", thread], ["handle", handle]] as const)
      if (v !== undefined && !isName(v)) throw new ApiError("bad_name", `${label}: use 1 to 32 characters from a-z, 0-9 and -`);

    // /v1/threads
    if (parts.length === 2) {
      if (m === "GET") return json(200, { threads: daemon.listThreads() });
      if (m === "POST") {
        const raw = await req.clone().text();
        let isInvite = false;
        try {
          isInvite = JSON.parse(raw)?.invite !== undefined;
        } catch {}
        if (isInvite) {
          const b = await body(req, {
            invite: { type: "string", required: true },
            handle: { type: "string", required: true, name: true },
            name: { type: "string", name: true },
          });
          return json(201, await daemon.joinFromInvite(b.invite, b.handle, b.name));
        }
        const b = await body(req, {
          name: { type: "string", required: true, name: true },
          relay: { type: "string", required: true },
          handle: { type: "string", required: true, name: true },
        });
        return json(201, daemon.createThread(b.name, b.relay, b.handle));
      }
    }
    // /v1/threads/{thread}
    if (parts.length === 3 && m === "DELETE") {
      daemon.removeThread(thread!);
      return new Response(null, { status: 204 });
    }
    // /v1/threads/{thread}/invites
    if (parts.length === 4 && sub === "invites" && m === "POST") {
      const b = await body(req, {
        handle: { type: "string", required: true, name: true },
        uses: { type: "integer", min: 1, max: 100 },
        expires_in: { type: "integer", min: 60, max: 604_800 },
      });
      return json(201, await daemon.createInvite(thread!, b.handle, b.uses ?? 1, b.expires_in ?? 600));
    }
    // /v1/threads/{thread}/members
    if (parts.length === 4 && sub === "members" && m === "POST") {
      const b = await body(req, { handle: { type: "string", required: true, name: true } });
      return json(201, daemon.joinMember(thread!, b.handle));
    }
    if (sub === "members" && handle !== undefined) {
      if (parts.length === 5) {
        if (m === "GET") {
          const mem = daemon.getMember(thread!, handle);
          return json(200, { handle, identity: mem.identity, connected: mem.connected, present: [...mem.present].sort() });
        }
        if (m === "DELETE") {
          daemon.leave(thread!, handle);
          return new Response(null, { status: 204 });
        }
      }
      if (parts.length === 6 && leaf === "messages" && m === "POST") {
        daemon.getMember(thread!, handle);
        const b = await body(req, {
          text: { type: "string" },
          files: { type: "string[]" },
          timeout: { type: "integer", min: 1 },
        });
        if (b.text === undefined && b.files === undefined) throw new ApiError("bad_request", "text: needs text, files or both");
        if (b.text !== undefined && utf8(b.text).length > MAX_TEXT) throw new ApiError("too_large", `text: over ${MAX_TEXT} bytes`);
        if (b.files !== undefined && b.files.length === 0) throw new ApiError("bad_request", "files: empty");
        const result = await sender.send(daemon, thread!, handle, {
          text: b.text,
          files: b.files,
          timeoutMs: Math.min((b.timeout ?? 30) * 1000, MAX_WAIT_MS),
        });
        return json(200, result);
      }
      if (parts.length === 6 && leaf === "inbox" && m === "GET") {
        for (const k of url.searchParams.keys())
          if (!["wait", "after", "limit"].includes(k)) throw new ApiError("bad_request", `${k}: unknown query parameter`);
        const w = url.searchParams.get("wait");
        let waitMs = 0;
        if (w === "forever") waitMs = Infinity;
        else if (w !== null) waitMs = Math.min(queryInt(url, "wait", 1, Number.MAX_SAFE_INTEGER)! * 1000, MAX_WAIT_MS);
        const after = queryInt(url, "after", 0, Number.MAX_SAFE_INTEGER);
        const limit = queryInt(url, "limit", 1, 1000) ?? 100;
        const mem = daemon.getMember(thread!, handle);
        const items = await mem.read({ after, limit, waitMs, signal: req.signal });
        return json(200, { items });
      }
      if (parts.length === 6 && leaf === "transfers" && m === "GET") {
        daemon.getMember(thread!, handle);
        return json(200, { transfers: sender.transfers(daemon, thread!, handle) });
      }
    }
    throw new ApiError("not_found", `no endpoint ${m} ${url.pathname}; GET / lists them`);
  }

  return async (req: Request): Promise<Response> => {
    try {
      return await route(req);
    } catch (e) {
      if (e instanceof ApiError) return errorResponse(e);
      daemon.log(`internal error: ${(e as Error).stack ?? e}`);
      return json(500, { error: { code: "internal", message: String((e as Error).message ?? e) } });
    }
  };
}
