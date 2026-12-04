// One client connection to a relay for one identity in one thread (protocol section 5):
// admission, presence, keep-alive, reconnecting, and frames matched to delivery reports.
import {
  makeHello,
  parseControl,
  PING,
  PING_INTERVAL_MS,
  PONG,
  PONG_TIMEOUT_MS,
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  type Control,
  type Keypair,
} from "@viska/protocol";
import type { Pipe } from "@viska/transport";
import { DaemonError } from "./errors";

export type Dialer = (relay: string, threadId: string) => Pipe;

export interface SessionListener {
  /** An identity connected. After a reconnect this also covers those who came while the member was away. */
  joined(identity: string): void;
  /** An identity disconnected. After a reconnect this also covers those who went while the member was away. */
  left(identity: string): void;
  /** A binary frame from another member, not yet opened. */
  frame(frame: Uint8Array): void;
  /** The relay admitted the member, after the joined and left reports of a reconnect. */
  connected(): void;
  /** An admitted connection ended. */
  disconnected(): void;
}

export interface SessionOptions {
  relay: string;
  threadId: string;
  identity: string;
  keypair: Keypair;
  dial: Dialer;
  log: (msg: string) => void;
  listener: SessionListener;
}

interface Pending {
  frame: Uint8Array;
  /** Resend after a drop (6.5). */
  resend: boolean;
  timeoutMs: number;
  sent: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve(to: string[]): void;
  reject(e: Error): void;
}

const ADMISSION_TIMEOUT_MS = 15_000;
const POST_TIMEOUT_MS = 10_000;

export class Session {
  present = new Set<string>();
  /** Identities connected when the last admitted connection ended, to report the difference after a reconnect. */
  private lastSeen = new Set<string>();
  private pipe: Pipe | null = null;
  private admitted = false;
  private running = false;
  private backoff = RECONNECT_MIN_MS;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  /** The next reconnect skips the backoff. */
  private reconnectNow = false;
  private pending: Pending[] = [];
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private pingTimer?: ReturnType<typeof setInterval>;
  private pongTimer?: ReturnType<typeof setTimeout>;

  constructor(private o: SessionOptions) {}

  get connected(): boolean {
    return this.admitted;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.connect();
  }

  /** Ends the session. Nothing reaches the listener afterwards. */
  stop(): void {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    const pipe = this.pipe;
    this.pipe = null;
    this.admitted = false;
    pipe?.close();
    for (const p of this.pending.splice(0)) {
      clearTimeout(p.timer);
      p.reject(new DaemonError("relay_unreachable", "the member stopped"));
    }
  }

  /** Drops the connection, or ends a backoff wait; the session reconnects at once. */
  drop(): void {
    if (!this.running) return;
    this.backoff = RECONNECT_MIN_MS;
    this.reconnectNow = true;
    if (this.pipe) return this.pipe.close();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.timers.delete(this.reconnectTimer);
    }
    this.scheduleReconnect();
  }

  /**
   * Sends one frame and resolves with the identities of the relay's delivery report.
   * Waits up to `timeoutMs` for a connection, and resends the frame if a drop cuts it off (6.5).
   */
  send(frame: Uint8Array, timeoutMs: number): Promise<string[]> {
    return this.queue(frame, timeoutMs, true);
  }

  /** Sends one frame without resending it after a drop. Resolves false when it did not reach the relay. */
  post(frame: Uint8Array): Promise<boolean> {
    return this.queue(frame, POST_TIMEOUT_MS, false).then(
      () => true,
      () => false,
    );
  }

  private queue(frame: Uint8Array, timeoutMs: number, resend: boolean): Promise<string[]> {
    if (!this.running) return Promise.reject(new DaemonError("not_found", "the member left"));
    return new Promise((resolve, reject) => {
      const p: Pending = { frame, resend, timeoutMs, sent: false, resolve, reject };
      this.pending.push(p);
      if (this.admitted) this.transmit(p);
      else this.armTimeout(p);
    });
  }

  private transmit(p: Pending) {
    clearTimeout(p.timer);
    p.sent = true;
    this.pipe!.send(p.frame);
  }

  private armTimeout(p: Pending) {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      // Only frames not on the wire are removed, so delivery reports stay in step.
      if (p.sent) return;
      this.pending.splice(this.pending.indexOf(p), 1);
      p.reject(new DaemonError("relay_unreachable", "no relay connection in time"));
    }, p.timeoutMs);
  }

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
    const pipe = this.o.dial(this.o.relay, this.o.threadId);
    this.pipe = pipe;
    const admission = this.later(() => {
      if (this.pipe === pipe && !this.admitted) pipe.close();
    }, ADMISSION_TIMEOUT_MS);
    pipe.listen({
      frame: (f) => {
        if (this.pipe !== pipe) return;
        if (typeof f !== "string") {
          if (this.admitted) this.o.listener.frame(f);
        } else if (f === PONG) {
          clearTimeout(this.pongTimer);
        } else {
          const c = parseControl(f);
          if (c) this.onControl(pipe, c, admission);
        }
      },
      close: () => {
        if (this.pipe === pipe) this.onClosed();
      },
    });
  }

  private onControl(pipe: Pipe, c: Control, admission: ReturnType<typeof setTimeout>) {
    const { identity, keypair, threadId, listener } = this.o;
    switch (c.type) {
      case "challenge":
        pipe.send(JSON.stringify(makeHello(threadId, c.nonce, identity, keypair.publicKey, keypair.secretKey)));
        break;
      case "admitted":
        clearTimeout(admission);
        this.timers.delete(admission);
        this.onAdmitted(c.present);
        break;
      case "joined":
        if (this.admitted && !this.present.has(c.identity)) {
          this.present.add(c.identity);
          listener.joined(c.identity);
        }
        break;
      case "left":
        if (this.admitted && this.present.delete(c.identity)) listener.left(c.identity);
        break;
      case "delivered":
        this.pending.shift()?.resolve(c.to);
        break;
      case "error":
        this.o.log(`${identity}: relay error ${c.code}`);
        break;
    }
  }

  private onAdmitted(present: string[]) {
    this.admitted = true;
    this.backoff = RECONNECT_MIN_MS;
    this.present = new Set(present);
    this.o.log(`${this.o.identity}: connected, ${present.length} present`);
    for (const id of this.lastSeen) if (!this.present.has(id)) this.o.listener.left(id);
    for (const id of this.present) if (!this.lastSeen.has(id)) this.o.listener.joined(id);
    // Resend what a drop cut off, in order, before anything new.
    for (const p of this.pending) this.transmit(p);
    this.pingTimer = setInterval(() => {
      const pipe = this.pipe;
      if (!pipe) return;
      pipe.send(PING);
      clearTimeout(this.pongTimer);
      this.pongTimer = setTimeout(() => {
        if (this.pipe === pipe) pipe.close();
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
    this.o.listener.connected();
  }

  private onClosed() {
    const wasAdmitted = this.admitted;
    this.pipe = null;
    this.admitted = false;
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    if (wasAdmitted) {
      this.lastSeen = this.present;
      this.present = new Set();
      this.o.log(`${this.o.identity}: disconnected`);
      this.o.listener.disconnected();
    }
    const keep: Pending[] = [];
    for (const p of this.pending) {
      if (!p.resend) {
        clearTimeout(p.timer);
        p.reject(new DaemonError("relay_unreachable", "the connection dropped"));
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
    const wait = this.reconnectNow ? 0 : this.backoff;
    this.reconnectNow = false;
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    this.reconnectTimer = this.later(() => {
      this.reconnectTimer = undefined;
      this.connect();
    }, wait);
  }
}
