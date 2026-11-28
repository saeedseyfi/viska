// The Cloudflare relay: a Worker with one Durable Object per thread and one per invite.
import { DurableObject } from "cloudflare:workers";
import { CLOSE_ERROR, onBinary, onClose, onOpen, onText, type Peer, type PeerState, type Room } from "viska/relay-core";
import { b64url, HELLO_TIMEOUT_MS, isThreadId, nowRfc3339 } from "viska/wire";
import {
  errorResponse,
  INVITE_PATH_RE,
  inviteInstructions,
  jsonResponse,
  parseCreateInvite,
  textResponse,
  THREAD_PATH_RE,
} from "viska/invite-http";

export interface Env {
  THREADS: DurableObjectNamespace<ThreadRoom>;
  INVITES: DurableObjectNamespace<InviteBox>;
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    const t = THREAD_PATH_RE.exec(url.pathname);
    if (t) {
      if (!isThreadId(t[1])) return errorResponse(404, "not_found");
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return errorResponse(426, "upgrade_required");
      return env.THREADS.get(env.THREADS.idFromName(t[1]!)).fetch(req);
    }
    if (url.pathname === "/v1/invites" && req.method === "POST") {
      let body: unknown;
      try {
        body = await req.json();
      } catch {
        return errorResponse(400, "bad_request");
      }
      const p = parseCreateInvite(body);
      if (!p) return errorResponse(400, "bad_request");
      const id = b64url(crypto.getRandomValues(new Uint8Array(16)));
      const expiresAt = Date.now() + p.expiresIn * 1000;
      await env.INVITES.get(env.INVITES.idFromName(id)).create(p.data, p.uses, expiresAt);
      return jsonResponse(201, { id, expires_at: nowRfc3339(expiresAt) });
    }
    const m = INVITE_PATH_RE.exec(url.pathname);
    if (m) {
      if (req.method === "POST") {
        const data = await env.INVITES.get(env.INVITES.idFromName(m[1]!)).redeem();
        return data ? jsonResponse(200, { data: b64url(data) }) : errorResponse(404, "not_found");
      }
      if (req.method === "GET") return textResponse(inviteInstructions());
    }
    if (url.pathname === "/" && req.method === "GET") return textResponse("Viska relay, protocol v1\n");
    return errorResponse(404, "not_found");
  },
};

interface Attachment extends PeerState {
  openedAt: number;
  /** Set when the relay closed the connection itself; its close was already handled. */
  closed?: boolean;
}

/** One thread. Forwards frames unread and stores nothing; connections hibernate between frames. */
export class ThreadRoom extends DurableObject<Env> {
  private threadId: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alives are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The room of the socket at hand; its tag carries the thread id across hibernation. */
  private room(ws: WebSocket): Room {
    const threadId = this.threadId ?? (this.threadId = this.ctx.getTags(ws)[0]!);
    return {
      threadId,
      peers: () =>
        this.ctx
          .getWebSockets()
          .filter((ws) => ws.readyState === WebSocket.OPEN && !(ws.deserializeAttachment() as Attachment | null)?.closed)
          .map((ws) => this.peer(ws)),
    };
  }

  private peer(ws: WebSocket): Peer {
    const self = this;
    return {
      key: ws,
      get state() {
        return ws.deserializeAttachment() as Attachment;
      },
      setState(s: PeerState) {
        const prev = ws.deserializeAttachment() as Attachment | null;
        ws.serializeAttachment({ ...s, openedAt: prev?.openedAt ?? Date.now(), closed: prev?.closed });
      },
      send(d: string | Uint8Array) {
        ws.send(d);
      },
      close(code: number, reason: string) {
        const a = ws.deserializeAttachment() as Attachment;
        if (a.closed) return;
        ws.serializeAttachment({ ...a, closed: true });
        try {
          ws.close(code, reason);
        } catch {}
        onClose(self.room(ws), a);
      },
    };
  }

  async fetch(req: Request): Promise<Response> {
    const threadId = THREAD_PATH_RE.exec(new URL(req.url).pathname)![1]!;
    this.threadId = threadId;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];
    this.ctx.acceptWebSocket(server, [threadId]);
    server.serializeAttachment({ nonce: "", identity: null, replaced: false, openedAt: Date.now() } satisfies Attachment);
    onOpen(this.peer(server));
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + HELLO_TIMEOUT_MS);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    const room = this.room(ws);
    if (typeof msg === "string") onText(room, this.peer(ws), msg);
    else onBinary(room, this.peer(ws), new Uint8Array(msg));
  }

  async webSocketClose(ws: WebSocket, code: number) {
    this.closed(ws);
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code);
    } catch {}
  }

  async webSocketError(ws: WebSocket) {
    this.closed(ws);
  }

  private closed(ws: WebSocket) {
    const a = ws.deserializeAttachment() as Attachment | null;
    if (!a || a.closed) return;
    ws.serializeAttachment({ ...a, closed: true });
    onClose(this.room(ws), a);
  }

  /** Closes connections that sent no valid hello in time. */
  async alarm() {
    const now = Date.now();
    let next = Infinity;
    for (const ws of this.ctx.getWebSockets()) {
      const a = ws.deserializeAttachment() as Attachment | null;
      if (!a || a.identity || a.closed) continue;
      if (a.openedAt + HELLO_TIMEOUT_MS <= now) this.peer(ws).close(CLOSE_ERROR, "no hello");
      else next = Math.min(next, a.openedAt + HELLO_TIMEOUT_MS);
    }
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }
}

/** One invite: sealed data the relay cannot open, with a use count and an expiry. */
export class InviteBox extends DurableObject<Env> {
  async create(data: Uint8Array, uses: number, expiresAt: number): Promise<void> {
    await this.ctx.storage.put("invite", { data, uses, expiresAt });
    await this.ctx.storage.setAlarm(expiresAt);
  }

  async redeem(): Promise<Uint8Array | null> {
    const inv = await this.ctx.storage.get<{ data: Uint8Array; uses: number; expiresAt: number }>("invite");
    if (!inv) return null;
    if (inv.expiresAt <= Date.now() || inv.uses <= 0) {
      await this.ctx.storage.deleteAll();
      return null;
    }
    if (inv.uses <= 1) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    } else await this.ctx.storage.put("invite", { ...inv, uses: inv.uses - 1 });
    return inv.data;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
