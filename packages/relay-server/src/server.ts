// The server relay: `viska relay`, plain HTTP and WebSocket on Bun, behind a TLS reverse proxy.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { isThreadId, MAX_FRAME, THREAD_PATH_RE } from "@viska/protocol";
import { error, handleHttp, RelayHub } from "@viska/relay";
import { Inbound, type Pipe } from "@viska/transport";
import { SqliteInviteStore } from "./invites";

export interface RelayServerOptions {
  hostname: string;
  port: number;
  dataDir: string;
  log?: (msg: string) => void;
}

interface WsData {
  threadId: string;
  inbound: Inbound;
}

/** The relay end of a pipe over a Bun server WebSocket. */
function serverPipe(ws: ServerWebSocket<WsData>): Pipe {
  let closed = false;
  return {
    get closed() {
      return closed || ws.data.inbound.done;
    },
    // Bun returns 0 when the socket is gone; -1 means queued under backpressure.
    send: (f) => !closed && ws.send(f) !== 0,
    close(code = 1000, reason = "") {
      if (closed) return;
      closed = true;
      ws.close(code, reason);
      ws.data.inbound.close(code, reason);
    },
    listen: (h) => ws.data.inbound.listen(h),
  };
}

export function startRelayServer(opts: RelayServerOptions) {
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const invites = new SqliteInviteStore(join(opts.dataDir, "invites.db"));
  const hub = new RelayHub();
  const purge = setInterval(() => invites.purge(), 60_000);
  const log = opts.log ?? (() => {});

  const server = Bun.serve<WsData, never>({
    hostname: opts.hostname,
    port: opts.port,
    async fetch(req, srv) {
      const t = THREAD_PATH_RE.exec(new URL(req.url).pathname);
      if (t) {
        if (!isThreadId(t[1])) return error(404, "not_found");
        if (srv.upgrade(req, { data: { threadId: t[1]!, inbound: new Inbound() } })) return undefined as unknown as Response;
        return error(426, "upgrade_required");
      }
      return (await handleHttp(req, invites)) ?? error(404, "not_found");
    },
    websocket: {
      // Above the protocol's limit, so the relay answers too_large itself.
      maxPayloadLength: MAX_FRAME + 65_536,
      open(ws) {
        hub.accept(ws.data.threadId, serverPipe(ws));
      },
      message(ws, msg) {
        ws.data.inbound.frame(typeof msg === "string" ? msg : new Uint8Array(msg));
      },
      close(ws, code, reason) {
        ws.data.inbound.close(code, reason);
      },
    },
  });
  log(`relay listening on ${server.hostname}:${server.port}`);
  return {
    server,
    hub,
    invites,
    url: `http://${server.hostname === "0.0.0.0" ? "127.0.0.1" : server.hostname}:${server.port}`,
    async stop() {
      clearInterval(purge);
      await server.stop(true);
      invites.close();
    },
  };
}
