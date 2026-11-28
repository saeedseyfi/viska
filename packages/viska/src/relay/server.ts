// The server relay: `viska relay`, plain HTTP and WebSocket behind a TLS reverse proxy.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { b64url, fromB64url } from "../wire/encoding";
import { isThreadId } from "../wire/identity";
import { MAX_FRAME, nowRfc3339 } from "../wire/message";
import { MAX_INVITE_DATA } from "../wire/thread";
import { RelayHub, type Connection } from "./hub";

export const INSTALL_URL = "https://github.com/saeedseyfi/viska/releases/latest/download/install.sh";
export const MAX_STORED_INVITES = 10_000;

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

/** Invites with a use count and an expiry (8.2). The relay stores only sealed data it cannot open. */
export class InviteStore {
  private db: Database;

  constructor(path: string, private cap = MAX_STORED_INVITES) {
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, data BLOB NOT NULL, uses INTEGER NOT NULL, expires_at INTEGER NOT NULL)");
  }

  purge(now = Date.now()) {
    this.db.query("DELETE FROM invites WHERE expires_at <= ? OR uses <= 0").run(now);
  }

  create(data: Uint8Array, uses: number, expiresIn: number, now = Date.now()): { id: string; expires_at: string } | null {
    this.purge(now);
    const count = (this.db.query("SELECT COUNT(*) AS n FROM invites").get() as { n: number }).n;
    if (count >= this.cap) return null;
    const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const expires = now + expiresIn * 1000;
    this.db.query("INSERT INTO invites (id, data, uses, expires_at) VALUES (?, ?, ?, ?)").run(id, data, uses, expires);
    return { id, expires_at: nowRfc3339(expires) };
  }

  /** Counts one use and returns the data, or null when unknown, used up or expired. */
  redeem(id: string, now = Date.now()): Uint8Array | null {
    return this.db.transaction(() => {
      const row = this.db.query("SELECT data, uses, expires_at FROM invites WHERE id = ?").get(id) as
        | { data: Uint8Array; uses: number; expires_at: number }
        | null;
      if (!row) return null;
      if (row.expires_at <= now || row.uses <= 0) {
        this.db.query("DELETE FROM invites WHERE id = ?").run(id);
        return null;
      }
      if (row.uses <= 1) this.db.query("DELETE FROM invites WHERE id = ?").run(id);
      else this.db.query("UPDATE invites SET uses = uses - 1 WHERE id = ?").run(id);
      return new Uint8Array(row.data);
    })();
  }

  close() {
    this.db.close();
  }
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const err = (status: number, code: string) => json(status, { error: { code } });

/** Handles the invite endpoints. Shared shape with the Cloudflare relay. */
export async function handleInviteRequest(req: Request, url: URL, store: InviteStore): Promise<Response | null> {
  if (url.pathname === "/v1/invites" && req.method === "POST") {
    let b: any;
    try {
      b = await req.json();
    } catch {
      return err(400, "bad_request");
    }
    const uses = b?.uses ?? 1;
    const expiresIn = b?.expires_in ?? 600;
    if (typeof b?.data !== "string" || !Number.isInteger(uses) || uses < 1 || uses > 100) return err(400, "bad_request");
    if (!Number.isInteger(expiresIn) || expiresIn < 60 || expiresIn > 604_800) return err(400, "bad_request");
    let data: Uint8Array;
    try {
      data = fromB64url(b.data);
    } catch {
      return err(400, "bad_request");
    }
    if (data.length === 0 || data.length > MAX_INVITE_DATA) return err(400, "bad_request");
    const r = store.create(data, uses, expiresIn);
    return r ? json(201, r) : err(429, "too_many_invites");
  }
  const m = /^\/v1\/invites\/([A-Za-z0-9_-]{22})$/.exec(url.pathname);
  if (m) {
    if (req.method === "POST") {
      const data = store.redeem(m[1]!);
      return data ? json(200, { data: b64url(data) }) : err(404, "not_found");
    }
    if (req.method === "GET") return new Response(inviteInstructions(), { headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  return null;
}

export interface RelayServerOptions {
  hostname: string;
  port: number;
  dataDir: string;
  log?: (msg: string) => void;
}

interface WsData {
  threadId: string;
  conn?: Connection;
}

export function startRelayServer(opts: RelayServerOptions) {
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 });
  const invites = new InviteStore(join(opts.dataDir, "invites.db"));
  const hub = new RelayHub();
  const purge = setInterval(() => invites.purge(), 60_000);
  const log = opts.log ?? (() => {});

  const server = Bun.serve<WsData, never>({
    hostname: opts.hostname,
    port: opts.port,
    async fetch(req, srv) {
      const url = new URL(req.url);
      const t = /^\/v1\/threads\/([^/]+)$/.exec(url.pathname);
      if (t) {
        if (!isThreadId(t[1])) return err(404, "not_found");
        if (srv.upgrade(req, { data: { threadId: t[1]! } })) return undefined as unknown as Response;
        return err(426, "upgrade_required");
      }
      const r = await handleInviteRequest(req, url, invites);
      if (r) return r;
      if (url.pathname === "/" && req.method === "GET") return new Response("Viska relay, protocol v1\n");
      return err(404, "not_found");
    },
    websocket: {
      maxPayloadLength: MAX_FRAME + 65_536,
      open(ws: ServerWebSocket<WsData>) {
        ws.data.conn = hub.connect(ws.data.threadId, {
          send(d) {
            if (ws.send(d) === 0) throw new Error("dropped");
          },
          close(code, reason) {
            ws.close(code, reason);
          },
        });
      },
      message(ws, msg) {
        if (typeof msg === "string") ws.data.conn?.text(msg);
        else ws.data.conn?.binary(new Uint8Array(msg));
      },
      close(ws) {
        ws.data.conn?.closed();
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
