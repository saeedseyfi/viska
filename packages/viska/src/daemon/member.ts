// One identity in one thread: its relay connection, inbox and received files (system design: Member).
import { b64url, fromB64url } from "../wire/encoding";
import { makeHello, parseControl, PING, PING_INTERVAL_MS, PONG, PONG_TIMEOUT_MS } from "../wire/control";
import { MAX_PAST_MS, newId, nowRfc3339, openMessage, sealMessage, type Header, type Message } from "../wire/message";
import type { ThreadFile } from "../wire/thread";
import type { Keypair } from "../wire/crypto";
import { ApiError } from "./errors";
import { Inbox, type NewItem } from "./inbox";
import type { Store } from "./store";
import type { Transport } from "./transport";

export const MAX_REMEMBERED_IDS = 10_000;
const ADMISSION_TIMEOUT_MS = 15_000;
const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 60_000;

export interface MemberContext {
  store: Store;
  keypair: Keypair;
  dial(relay: string, threadId: string): Transport;
  knownKey(identity: string): string | undefined;
  recordKey(identity: string, key: string): void;
  log(msg: string): void;
  /** Lets file transfer see the messages and presence events it needs. */
  transfers?: TransferHooks;
}

export interface TransferHooks {
  onMessage(member: Member, msg: Message): void;
  onLeft(member: Member, identity: string): void;
  onDisconnected(member: Member): void;
  onLeave(member: Member): void;
}

interface MemberState {
  cursor: number;
  /** Accepted text and files message ids, with the time they were accepted. */
  ids: [string, number][];
}

interface Pending {
  frame: Uint8Array;
  sent: boolean;
  /** Fail instead of resending after a drop; for chunks and acks of a transfer that the drop ends. */
  noResend: boolean;
  timeoutMs: number;
  timer?: ReturnType<typeof setTimeout>;
  resolve(to: string[]): void;
  reject(e: Error): void;
}

export class Member {
  readonly identity: string;
  readonly dir: string[];
  readonly inbox: Inbox;
  readonly threadKey: Uint8Array;
  present = new Set<string>();

  private state: MemberState;
  private seen: Map<string, number>;
  private transport: Transport | null = null;
  private admitted = false;
  private running = false;
  private lastPresent: Set<string> | null = null;
  private pending: Pending[] = [];
  private connWaiters = new Set<() => void>();
  private backoff = BACKOFF_START_MS;
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;

  constructor(
    readonly ctx: MemberContext,
    readonly thread: ThreadFile,
    readonly handle: string,
    identity: string,
  ) {
    this.identity = identity;
    this.threadKey = fromB64url(thread.key);
    this.dir = ["members", thread.name, handle];
    ctx.store.ensureDir(...this.dir);
    this.state = ctx.store.readJson<MemberState>(...this.dir, "state.json") ?? { cursor: 0, ids: [] };
    this.seen = new Map(this.state.ids);
    this.inbox = new Inbox(ctx.store, this.dir, this.state.cursor);
  }

  get connected(): boolean {
    return this.admitted;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  /** Stops the connection; the member stays joined on disk. */
  stop(): void {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.transport?.close();
    for (const p of this.pending.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new ApiError("relay_unreachable", "the daemon is stopping"));
    }
    for (const w of this.connWaiters) w();
    this.inbox.close();
  }

  /** Ends the member and deletes its folder: inbox, state and received files. */
  leave(): void {
    this.ctx.transfers?.onLeave(this);
    this.stop();
    this.ctx.store.remove(...this.dir);
  }

  persist(): void {
    this.state = { cursor: this.inbox.cursor, ids: [...this.seen] };
    this.ctx.store.writeJson(this.state, ...this.dir, "state.json");
  }

  addItem(item: NewItem): void {
    if (this.running) this.inbox.add(item);
  }

  async read(opts: { after?: number; limit: number; waitMs: number; signal?: AbortSignal }) {
    const before = this.inbox.cursor;
    const items = await this.inbox.read(opts);
    if (this.inbox.cursor !== before) this.persist();
    return items;
  }

  // ---- Sending ----

  header(type: Header["type"], body: Header["body"], id = newId()): Header {
    return {
      v: 1,
      id,
      thread: this.thread.thread_id,
      from: this.identity,
      key: b64url(this.ctx.keypair.publicKey),
      sent_at: nowRfc3339(),
      type,
      body,
    } as Header;
  }

  frame(header: Header, payload = new Uint8Array()): Uint8Array {
    return sealMessage(this.threadKey, header, payload, this.ctx.keypair.secretKey);
  }

  /**
   * Sends one frame and resolves with the identities in the relay's delivery report.
   * Waits up to `timeoutMs` for a relay connection; a frame cut off by a drop is resent after reconnecting (6.5).
   */
  sendFrame(frame: Uint8Array, timeoutMs: number, noResend = false): Promise<string[]> {
    if (!this.running) return Promise.reject(new ApiError("not_found", "the member left"));
    return new Promise((resolve, reject) => {
      const p: Pending = { frame, sent: false, noResend, timeoutMs, resolve, reject };
      this.pending.push(p);
      if (this.admitted) this.transmit(p);
      else this.armTimeout(p);
    });
  }

  /** Waits until the member is connected. */
  async waitConnected(timeoutMs: number): Promise<void> {
    if (this.admitted) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        this.connWaiters.delete(done);
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      this.connWaiters.add(done);
    });
    if (!this.admitted) throw new ApiError("relay_unreachable", "no relay connection in time");
  }

  private transmit(p: Pending) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = undefined;
    p.sent = true;
    this.transport!.send(p.frame);
  }

  private armTimeout(p: Pending) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      // Only frames not on the wire are removed, so delivery reports stay in step.
      if (p.sent) return;
      this.pending.splice(this.pending.indexOf(p), 1);
      p.reject(new ApiError("relay_unreachable", "no relay connection in time"));
    }, p.timeoutMs);
  }

  // ---- Connection ----

  private later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    this.timers.add(t);
    return t;
  }

  private connect() {
    if (!this.running) return;
    let t: Transport;
    try {
      t = this.ctx.dial(this.thread.relay, this.thread.thread_id);
    } catch (e) {
      this.ctx.log(`${this.identity}: dial failed: ${e}`);
      this.scheduleReconnect();
      return;
    }
    this.transport = t;
    const admissionTimer = this.later(() => {
      if (this.transport === t && !this.admitted) t.close();
    }, ADMISSION_TIMEOUT_MS);

    t.onText = (s) => {
      if (this.transport !== t) return;
      if (s === PONG) {
        clearTimeout(this.pongTimer);
        return;
      }
      const c = parseControl(s);
      if (!c) return;
      switch (c.type) {
        case "challenge":
          if (typeof c.nonce === "string")
            t.send(JSON.stringify(makeHello(this.thread.thread_id, c.nonce, this.identity, this.ctx.keypair.publicKey, this.ctx.keypair.secretKey)));
          break;
        case "admitted":
          clearTimeout(admissionTimer);
          this.timers.delete(admissionTimer);
          this.onAdmitted(Array.isArray(c.present) ? c.present : []);
          break;
        case "joined":
          if (this.admitted && !this.present.has(c.identity)) {
            this.present.add(c.identity);
            this.addItem({ kind: "joined", identity: c.identity });
          }
          break;
        case "left":
          if (this.admitted && this.present.delete(c.identity)) {
            this.addItem({ kind: "left", identity: c.identity });
            this.ctx.transfers?.onLeft(this, c.identity);
          }
          break;
        case "delivered": {
          const p = this.pending.shift();
          if (p) p.resolve(Array.isArray(c.to) ? c.to : []);
          break;
        }
        case "error":
          this.ctx.log(`${this.identity}: relay error ${c.code}`);
          break;
      }
    };
    t.onBinary = (b) => {
      if (this.transport === t && this.admitted) this.onFrame(b);
    };
    t.onClose = () => {
      if (this.transport !== t) return;
      this.onDisconnected();
    };
  }

  private onAdmitted(present: string[]) {
    this.admitted = true;
    this.backoff = BACKOFF_START_MS;
    const now = new Set(present.filter((p) => typeof p === "string"));
    const before = this.lastPresent ?? new Set<string>();
    for (const id of before) if (!now.has(id)) this.addItem({ kind: "left", identity: id });
    for (const id of now) if (!before.has(id)) this.addItem({ kind: "joined", identity: id });
    this.present = now;
    this.ctx.log(`${this.identity}: connected, ${now.size} present`);
    // Resend what a drop cut off, in order, before anything new.
    for (const p of this.pending) this.transmit(p);
    this.pingTimer = setInterval(() => {
      if (!this.transport) return;
      this.transport.send(PING);
      clearTimeout(this.pongTimer);
      const t = this.transport;
      this.pongTimer = setTimeout(() => {
        if (this.transport === t) t.close();
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
    for (const w of [...this.connWaiters]) w();
  }

  private onDisconnected() {
    const wasAdmitted = this.admitted;
    this.transport = null;
    this.admitted = false;
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    if (wasAdmitted) {
      this.lastPresent = this.present;
      this.present = new Set();
      this.ctx.log(`${this.identity}: disconnected`);
      this.ctx.transfers?.onDisconnected(this);
    }
    const keep: Pending[] = [];
    for (const p of this.pending) {
      if (p.noResend) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new ApiError("relay_unreachable", "the connection dropped"));
        continue;
      }
      p.sent = false;
      if (this.running) this.armTimeout(p);
      keep.push(p);
    }
    this.pending = keep;
    this.scheduleReconnect();
  }

  private scheduleReconnect() {
    if (!this.running) return;
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
    this.later(() => this.connect(), wait);
  }

  /** Drops connections that point the member at a dead pipe, then reconnects at once. */
  reconnectNow(): void {
    this.backoff = BACKOFF_START_MS;
    this.transport?.close();
  }

  // ---- Receiving (6.4) ----

  private onFrame(frame: Uint8Array) {
    const r = openMessage(this.threadKey, this.thread.thread_id, frame);
    if (!r.ok) {
      this.ctx.log(`${this.identity}: dropped a frame: ${r.reason}`);
      return;
    }
    const { header } = r.message;
    if (header.from === this.identity) return;
    const known = this.ctx.knownKey(header.from);
    if (known !== undefined && known !== header.key) {
      this.ctx.log(`${this.identity}: dropped a message from ${header.from}: key differs from the recorded key`);
      return;
    }
    if (header.type === "text" || header.type === "files") {
      if (this.seen.has(header.id)) return;
      this.remember(header.id);
    }
    if (known === undefined) this.ctx.recordKey(header.from, header.key);

    if (header.type === "text") {
      this.addItem({ kind: "message", id: header.id, from: header.from, sent_at: header.sent_at, text: header.body.text });
      return;
    }
    this.ctx.transfers?.onMessage(this, r.message);
  }

  private remember(id: string) {
    const now = Date.now();
    this.seen.set(id, now);
    for (const [k, t] of this.seen) {
      if (this.seen.size <= MAX_REMEMBERED_IDS && t >= now - MAX_PAST_MS) break;
      this.seen.delete(k);
    }
    this.persist();
  }
}
