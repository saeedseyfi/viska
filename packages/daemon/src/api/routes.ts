// The Local API (local-api.yaml): HTTP with JSON on the daemon's Unix socket.
import { INVITE_EXPIRES_IN, INVITE_USES, MAX_TEXT, utf8 } from "@viska/protocol";
import type { Daemon } from "../daemon";
import { DaemonError, type ErrorCode } from "../errors";
import { buildGuide, OPENAPI } from "./guide";
import { checkBody, checkName, onlyQuery, parseObject, queryInt } from "./validate";

/** The HTTP status of each error code of the Local API. */
export const STATUS: Record<ErrorCode, number> = {
  bad_request: 400,
  bad_name: 400,
  file_not_found: 400,
  not_found: 404,
  invite_not_found: 404,
  thread_exists: 409,
  member_exists: 409,
  local_thread: 409,
  too_large: 413,
  relay_unreachable: 503,
};

/** The longest a timer can wait; longer waits are capped to it. */
const MAX_WAIT_MS = 2_147_483_647;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const noContent = () => new Response(null, { status: 204 });

type Handler = (req: Request, url: URL, p: { thread?: string; handle?: string }) => Promise<Response> | Response;

export function createHandler(daemon: Daemon) {
  const guide = buildGuide();
  const member = (p: { thread?: string; handle?: string }) => daemon.getMember(p.thread!, p.handle!);

  const routes: [string, string, Handler][] = [
    ["GET", "/", () => new Response(guide, { headers: { "content-type": "text/plain; charset=utf-8" } })],
    ["GET", "/v1/openapi.json", () => json(200, OPENAPI)],
    ["GET", "/v1/threads", () => json(200, { threads: daemon.listThreads() })],
    [
      "POST",
      "/v1/threads",
      async (req) => {
        const b = parseObject(await req.text());
        if (b.invite !== undefined) {
          const j = checkBody(b, {
            invite: { type: "string", required: true },
            handle: { type: "string", required: true, name: true },
            name: { type: "string", name: true },
          });
          return json(201, await daemon.joinFromInvite(j.invite, j.handle, j.name));
        }
        const c = checkBody(b, {
          name: { type: "string", required: true, name: true },
          relay: { type: "string", required: true },
          handle: { type: "string", required: true, name: true },
        });
        return json(201, daemon.createThread(c.name, c.relay, c.handle));
      },
    ],
    ["DELETE", "/v1/threads/{thread}", (_r, _u, p) => (daemon.removeThread(p.thread!), noContent())],
    [
      "POST",
      "/v1/threads/{thread}/invites",
      async (req, _u, p) => {
        const b = checkBody(parseObject(await req.text()), {
          handle: { type: "string", required: true, name: true },
          uses: { type: "integer", min: INVITE_USES.min, max: INVITE_USES.max },
          expires_in: { type: "integer", min: INVITE_EXPIRES_IN.min, max: INVITE_EXPIRES_IN.max },
        });
        return json(201, await daemon.createInvite(p.thread!, b.handle, b.uses ?? INVITE_USES.default, b.expires_in ?? INVITE_EXPIRES_IN.default));
      },
    ],
    [
      "POST",
      "/v1/threads/{thread}/members",
      async (req, _u, p) => {
        const b = checkBody(parseObject(await req.text()), { handle: { type: "string", required: true, name: true } });
        return json(201, daemon.join(p.thread!, b.handle));
      },
    ],
    [
      "GET",
      "/v1/threads/{thread}/members/{handle}",
      (_r, _u, p) => {
        const m = member(p);
        return json(200, { handle: m.handle, identity: m.identity, connected: m.connected, present: [...m.present].sort() });
      },
    ],
    ["DELETE", "/v1/threads/{thread}/members/{handle}", (_r, _u, p) => (daemon.leave(p.thread!, p.handle!), noContent())],
    [
      "POST",
      "/v1/threads/{thread}/members/{handle}/messages",
      async (req, _u, p) => {
        const m = member(p);
        const b = checkBody(parseObject(await req.text()), {
          text: { type: "string" },
          files: { type: "string[]" },
          timeout: { type: "integer", min: 1 },
        });
        if (b.text === undefined && b.files === undefined) throw new DaemonError("bad_request", "text: needs text, files or both");
        if (b.text !== undefined && utf8(b.text).length > MAX_TEXT) throw new DaemonError("too_large", `text: over ${MAX_TEXT} bytes`);
        if (b.files !== undefined && b.files.length === 0) throw new DaemonError("bad_request", "files: empty");
        return json(200, await m.send({ text: b.text, files: b.files, timeoutMs: Math.min((b.timeout ?? 30) * 1000, MAX_WAIT_MS) }));
      },
    ],
    [
      "GET",
      "/v1/threads/{thread}/members/{handle}/inbox",
      async (req, url, p) => {
        onlyQuery(url, ["wait", "after", "limit"]);
        const w = url.searchParams.get("wait");
        const waitMs =
          w === "forever" ? Infinity : w === null ? 0 : Math.min(queryInt(url, "wait", 1, Number.MAX_SAFE_INTEGER)! * 1000, MAX_WAIT_MS);
        const after = queryInt(url, "after", 0, Number.MAX_SAFE_INTEGER);
        const limit = queryInt(url, "limit", 1, 1000) ?? 100;
        return json(200, { items: await member(p).read({ after, limit, waitMs, signal: req.signal }) });
      },
    ],
    ["GET", "/v1/threads/{thread}/members/{handle}/transfers", (_r, _u, p) => json(200, { transfers: member(p).transfers() })],
  ];

  const compiled = routes.map(([method, path, handler]) => ({
    method,
    re: new RegExp("^" + path.replace(/\{(\w+)\}/g, "(?<$1>[^/]+)") + "$"),
    handler,
  }));

  async function route(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const matches = compiled.map((r) => ({ r, m: r.re.exec(url.pathname) })).filter((x) => x.m);
    if (matches.length === 0) throw new DaemonError("not_found", `no endpoint ${url.pathname}; GET / lists them`);
    const hit = matches.find((x) => x.r.method === req.method);
    if (!hit) throw new DaemonError("not_found", `no endpoint ${req.method} ${url.pathname}; GET / lists them`);
    const params: { thread?: string; handle?: string } = {};
    for (const [k, v] of Object.entries(hit.m!.groups ?? {})) {
      const value = decodeURIComponent(v);
      checkName(k, value);
      params[k as "thread" | "handle"] = value;
    }
    return hit.r.handler(req, url, params);
  }

  return async (req: Request): Promise<Response> => {
    try {
      return await route(req);
    } catch (e) {
      if (e instanceof DaemonError) return json(STATUS[e.code], { error: { code: e.code, message: e.message } });
      daemon.log(`internal error: ${(e as Error).stack ?? e}`);
      return json(500, { error: { code: "internal", message: String((e as Error).message ?? e) } });
    }
  };
}
