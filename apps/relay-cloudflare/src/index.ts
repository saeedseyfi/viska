// The Cloudflare relay: a Worker with one Durable Object per thread and one per invite.
import { DurableObject } from "cloudflare:workers";
import { PING, PONG } from "@viska/protocol";
import {
  handleRequest,
  onBinary,
  onClosed,
  onOpen,
  onText,
  redeemInvite,
  sweep,
  type InviteRecord,
  type InviteStore,
  type Peer,
  type PeerState,
  type Room,
} from "@viska/relay";

const THREAD_HEADER = "x-viska-thread";

/** Workers throws when a socket the runtime already closed is closed again. */
function closeSocket(ws: WebSocket, code: number, reason?: string) {
  try {
    ws.close(code, reason);
  } catch {}
}

export interface Env {
  THREADS: DurableObjectNamespace<ThreadRoom>;
  INVITES: DurableObjectNamespace<InviteBox>;
}

/** Each invite lives in its own Durable Object, named by the invite id. */
const inviteStore = (env: Env): InviteStore => ({
  insert: (id, r) => env.INVITES.get(env.INVITES.idFromName(id)).insert(r),
  redeem: (id, now) => env.INVITES.get(env.INVITES.idFromName(id)).redeem(now),
});

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const r = await handleRequest(req, inviteStore(env));
    if (r instanceof Response) return r;
    const forward = new Request(req);
    forward.headers.set(THREAD_HEADER, r.threadId);
    return env.THREADS.get(env.THREADS.idFromName(r.threadId)).fetch(forward);
  },
};

/** One thread. Its connections hibernate between frames; each keeps its PeerState as its attachment. */
export class ThreadRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Keep-alives are answered without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(PING, PONG));
  }

  /** The thread id travels as the tag of every socket, so it survives hibernation. */
  private room(threadId: string): Room {
    return { threadId, peers: () => this.ctx.getWebSockets(threadId).map((ws) => this.peer(ws)) };
  }

  private roomOf(ws: WebSocket): Room {
    return this.room(this.ctx.getTags(ws)[0]!);
  }

  private peer(ws: WebSocket): Peer {
    return {
      get state() {
        return ws.deserializeAttachment() as PeerState;
      },
      setState: (s) => ws.serializeAttachment(s),
      send(f) {
        if (ws.readyState !== WebSocket.OPEN) return false;
        ws.send(f);
        return true;
      },
      close: (code, reason) => closeSocket(ws, code, reason),
    };
  }

  async fetch(req: Request): Promise<Response> {
    const threadId = req.headers.get(THREAD_HEADER)!;
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server!, [threadId]);
    const deadline = onOpen(this.peer(server!));
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm > deadline) await this.ctx.storage.setAlarm(deadline);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) {
    const room = this.roomOf(ws);
    if (typeof msg === "string") onText(room, this.peer(ws), msg);
    else onBinary(room, this.peer(ws), new Uint8Array(msg));
  }

  async webSocketClose(ws: WebSocket, code: number) {
    onClosed(this.roomOf(ws), this.peer(ws));
    // Workers needs the close answered; 1005 and 1006 are reserved and cannot be sent back.
    closeSocket(ws, code === 1005 || code === 1006 ? 1000 : code);
  }

  async webSocketError(ws: WebSocket) {
    onClosed(this.roomOf(ws), this.peer(ws));
  }

  /** The hello deadline. Every socket of this object carries the same thread tag. */
  async alarm() {
    const ws = this.ctx.getWebSockets()[0];
    if (!ws) return;
    const next = sweep(this.roomOf(ws));
    if (next !== Infinity) await this.ctx.storage.setAlarm(next);
  }
}

/**
 * One invite: sealed data the relay cannot open, with a use count and an expiry.
 * One object per invite, so this relay sets no cap on stored invites (the protocol allows one).
 */
export class InviteBox extends DurableObject<Env> {
  async insert(r: InviteRecord): Promise<boolean> {
    await this.ctx.storage.put("invite", r);
    await this.ctx.storage.setAlarm(r.expiresAt);
    return true;
  }

  async redeem(now: number): Promise<Uint8Array | null> {
    const { data, keep } = redeemInvite((await this.ctx.storage.get<InviteRecord>("invite")) ?? null, now);
    if (keep) await this.ctx.storage.put("invite", keep);
    else await this.ctx.storage.deleteAll();
    return data;
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
