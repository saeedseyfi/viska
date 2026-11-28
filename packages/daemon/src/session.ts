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
  type Keypair,
} from "@viska/protocol";
import type { Frame, Pipe } from "@viska/transport";
import { DaemonError } from "./errors";

/** Opens a pipe to a thread on a relay. */
export type Dialer = (relay: string, threadId: string) => Pipe;

export interface SessionListener {
  /** Admitted, with the identities connected now. */
  admitted(present: string[]): void;
  joined(identity: string): void;
  left(identity: string): void;
  /** A binary frame from another member, not yet opened. */
  frame(frame: Uint8Array): void;
  /** The connection ended; `wasAdmitted` tells whether it had been admitted. */
  disconnected(wasAdmitted: boolean): void;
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

export interface SendOptions {
  /** How long to wait for a connection. */
  timeoutMs: number;
  /** Resend after a drop (6.5). Off for chunks and acks, whose transfer the drop ends. */
  resend: boolean;
}

interface Pending extends SendOptions {
  frame: Uint8Array;
  sent: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve(to: string[]): void;
  reject(e: Error): void;
}

const ADMISSION_TIMEOUT_MS = 15_000;

export class Session {
  present = new Set<string>();
  private pipe: Pipe | null = null;
  private admitted = false;
  private running = false;
  private backoff = RECONNECT_MIN_MS;
  private pending: Pending[] = [];
  private connWaiters = new Set<() => void>();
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

  stop(reason = "the member stopped"): void {
    this.running = false;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.pipe?.close();
    for (const p of this.pending.splice(0)) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(new DaemonError("relay_unreachable", reason));
    }
    for (const w of [...this.connWaiters]) w();
  }

  /** Drops the connection; the session reconnects at once. */
  drop(): void {
    this.backoff = RECONNECT_MIN_MS;
    this.pipe?.close();
  }

  /** Sends one frame and resolves with the identities of the relay's delivery report. */
  send(frame: Uint8Array, opts: SendOptions): Promise<string[]> {
    if (!this.running) return Promise.reject(new DaemonError("not_found", "the member left"));
    return new Promise((resolve, reject) => {
      const p: Pending = { ...opts, frame, sent: false, resolve, reject };
      this.pending.push(p);
      if (this.admitted) this.transmit(p);
      else this.armTimeout(p);
    });
  }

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
    if (!this.admitted) throw new DaemonError("relay_unreachable", "no relay connection in time");
  }

  private transmit(p: Pending) {
    if (p.timer) clearTimeout(p.timer);
    p.timer = undefined;
    p.sent = true;
    this.pipe!.send(p.frame);
  }

  private armTimeout(p: Pending) {
    if (p.timer) clearTimeout(p.timer);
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
    let pipe: Pipe;
    try {
      pipe = this.o.dial(this.o.relay, this.o.threadId);
    } catch (e) {
      this.o.log(`${this.o.identity}: dial failed: ${e}`);
      this.scheduleReconnect();
      return;
    }
    this.pipe = pipe;
    const admission = this.later(() => {
      if (this.pipe === pipe && !this.admitted) pipe.close();
    }, ADMISSION_TIMEOUT_MS);
    pipe.listen({
      frame: (f: Frame) => {
        if (this.pipe !== pipe) return;
        if (typeof f !== "string") {
          if (this.admitted) this.o.listener.frame(f);
          return;
        }
        if (f === PONG) return void clearTimeout(this.pongTimer);
        this.onControl(pipe, f, admission);
      },
      close: () => {
        if (this.pipe === pipe) this.onClosed();
      },
    });
  }

  private onControl(pipe: Pipe, text: string, admission: ReturnType<typeof setTimeout>) {
    const c = parseControl(text);
    if (!c) return;
    const { identity, keypair, threadId, listener } = this.o;
    switch (c.type) {
      case "challenge":
        if (typeof c.nonce === "string") pipe.send(JSON.stringify(makeHello(threadId, c.nonce, identity, keypair.publicKey, keypair.secretKey)));
        break;
      case "admitted":
        clearTimeout(admission);
        this.timers.delete(admission);
        this.onAdmitted(Array.isArray(c.present) ? c.present.filter((p) => typeof p === "string") : []);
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
      case "delivered": {
        const p = this.pending.shift();
        if (p) p.resolve(Array.isArray(c.to) ? c.to : []);
        break;
      }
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
    this.o.listener.admitted(present);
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
    for (const w of [...this.connWaiters]) w();
  }

  private onClosed() {
    const wasAdmitted = this.admitted;
    this.pipe = null;
    this.admitted = false;
    this.present = new Set();
    clearInterval(this.pingTimer);
    clearTimeout(this.pongTimer);
    if (wasAdmitted) this.o.log(`${this.o.identity}: disconnected`);
    this.o.listener.disconnected(wasAdmitted);
    const keep: Pending[] = [];
    for (const p of this.pending) {
      if (!p.resend) {
        if (p.timer) clearTimeout(p.timer);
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
    const wait = this.backoff;
    this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
    this.later(() => this.connect(), wait);
  }
}
