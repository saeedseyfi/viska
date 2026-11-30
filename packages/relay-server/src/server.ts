// The server relay: plain HTTP and WebSocket on Bun, on a TCP port behind a TLS reverse proxy,
// or on a Unix socket for the relay of one OS user on one machine.
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { error, handleRequest, RelayHub } from "@viska/relay";
import { CLOSE_NORMAL, Inbound, type Pipe } from "@viska/transport";
import { SqliteInviteStore } from "./invites";

/** Cloudflare's WebSocket message limit; Bun closes the socket above it without a too_large error. */
const MAX_WS_MESSAGE = 32 * 1024 * 1024;
/** How often expired invites are deleted. */
const PURGE_INTERVAL_MS = 60_000;

export type RelayServerOptions = (
  | { hostname: string; port: number; unix?: undefined }
  /** A Unix socket. Its folder decides who can connect; a stale socket file there is replaced. */
  | { unix: string; hostname?: undefined; port?: undefined }
) &
  (
    | { invites?: true; /** Where the invite store lives. */ dataDir: string }
    /** Serves no invites: every invite request gets 403 `invites_disabled`. */
    | { invites: false; dataDir?: undefined }
  );

interface WsData {
  threadId: string;
  inbound: Inbound;
}

/** The relay end of a pipe over a Bun server WebSocket. */
function serverPipe(ws: ServerWebSocket<WsData>): Pipe {
  let closed = false;
  return {
    // Bun returns 0 when the socket is gone; -1 means queued under backpressure.
    send: (f) => !closed && ws.send(f) !== 0,
    close(code = CLOSE_NORMAL, reason = "") {
      if (closed) return;
      closed = true;
      ws.close(code, reason);
      ws.data.inbound.close(code, reason);
    },
    listen: (h) => ws.data.inbound.listen(h),
  };
}

export function startRelayServer(opts: RelayServerOptions) {
  let invites: SqliteInviteStore | null = null;
  if (opts.invites !== false) {
    mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
    invites = new SqliteInviteStore(join(opts.dataDir, "invites.db"));
  }
  const hub = new RelayHub();
  const purge = invites && setInterval(() => invites.purge(Date.now()), PURGE_INTERVAL_MS);
  if (opts.unix) rmSync(opts.unix, { force: true });

  const server = Bun.serve<WsData, never>({
    ...(opts.unix ? { unix: opts.unix } : { hostname: opts.hostname, port: opts.port }),
    async fetch(req, srv) {
      const r = await handleRequest(req, invites);
      if (r instanceof Response) return r;
      return srv.upgrade(req, { data: { threadId: r.threadId, inbound: new Inbound() } })
        ? (undefined as unknown as Response)
        : error(400, "bad_request");
    },
    websocket: {
      // Well above the protocol's limit, so the relay answers too_large itself, as the Cloudflare relay does.
      maxPayloadLength: MAX_WS_MESSAGE,
      open: (ws) => hub.accept(ws.data.threadId, serverPipe(ws)),
      message: (ws, msg) => ws.data.inbound.frame(typeof msg === "string" ? msg : new Uint8Array(msg)),
      close: (ws, code, reason) => ws.data.inbound.close(code, reason),
    },
  });
  let stopped = false;
  return {
    server,
    async stop() {
      if (stopped) return;
      stopped = true;
      if (purge) clearInterval(purge);
      await server.stop(true);
      invites?.close();
      if (opts.unix) rmSync(opts.unix, { force: true });
    },
  };
}
