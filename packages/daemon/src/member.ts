// One identity in one thread (system design: Member). Receives through its session, checks what arrives
// (6.4), keeps the inbox, and sends text and files.
import {
  b64url,
  fromB64url,
  MAX_PAST_MS,
  MAX_REMEMBERED_IDS,
  newId,
  nowRfc3339,
  openMessage,
  sealMessage,
  type Header,
  type Keypair,
  type Message,
  type ThreadFile,
} from "@viska/protocol";
import { Inbox, type InboxItem, type NewItem } from "./inbox";
import { Session, type Dialer, type SessionListener } from "./session";
import type { KnownKeys } from "./state/keys";
import type { Store } from "./state/store";
import { prepareFiles } from "./transfer/files";
import { IncomingFiles, type TransferProgress } from "./transfer/incoming";
import { OutgoingTransfer } from "./transfer/outgoing";

export interface MemberContext {
  store: Store;
  keypair: Keypair;
  keys: KnownKeys;
  dial: Dialer;
  log(msg: string): void;
  transferStallMs?: number;
}

export interface SendResult {
  id: string;
  delivered_to: string[];
  files?: { name: string; size: number; received_by: string[] }[];
}

interface MemberState {
  cursor: number;
  /** Accepted text and files message ids, with the time they were accepted. */
  ids: [string, number][];
}

/** Waits for a chunk's or an ack's delivery report at most this long. */
const CONTROL_TIMEOUT_MS = 10_000;

export class Member implements SessionListener {
  readonly identity: string;
  readonly dir: string[];
  readonly inbox: Inbox;
  readonly session: Session;
  private threadKey: Uint8Array;
  private seen: Map<string, number>;
  private incoming: IncomingFiles;
  private outgoing = new Set<OutgoingTransfer>();
  /** Who was present at the end of the last connection, to report who came and went after a reconnect. */
  private lastPresent = new Set<string>();
  private running = false;

  constructor(
    private ctx: MemberContext,
    readonly thread: ThreadFile,
    readonly handle: string,
    identity: string,
  ) {
    this.identity = identity;
    this.threadKey = fromB64url(thread.key);
    this.dir = ["members", thread.name, handle];
    ctx.store.ensureDir(...this.dir);
    const state = ctx.store.readJson<MemberState>(...this.dir, "state.json") ?? { cursor: 0, ids: [] };
    this.seen = new Map(state.ids);
    this.inbox = new Inbox(ctx.store, this.dir, state.cursor);
    this.session = new Session({
      relay: thread.relay,
      threadId: thread.thread_id,
      identity,
      keypair: ctx.keypair,
      dial: ctx.dial,
      log: ctx.log,
      listener: this,
    });
    this.incoming = new IncomingFiles(
      ctx.store.path(...this.dir, "files"),
      {
        ack: (file, received, error) => void this.sendAck(file, received, error),
        complete: (msg, files) => {
          if (msg.header.type !== "files") return;
          const h = msg.header;
          this.addItem({ kind: "message", id: h.id, from: h.from, sent_at: h.sent_at, text: h.body.text, files });
        },
        failed: (msg, reason) => this.addItem({ kind: "transfer_failed", id: msg.header.id, from: msg.header.from, reason }),
        log: (m) => ctx.log(`${identity}: ${m}`),
      },
      ctx.transferStallMs,
    );
  }

  get connected(): boolean {
    return this.session.connected;
  }

  get present(): Set<string> {
    return this.session.present;
  }

  start(): void {
    this.running = true;
    this.session.start();
  }

  /** Stops the connection; the member stays joined on disk. */
  stop(): void {
    this.running = false;
    for (const o of this.outgoing) o.end();
    this.session.stop();
    this.inbox.close();
  }

  /** Ends the member and deletes its folder: inbox, state and received files. */
  leave(): void {
    this.incoming.close();
    this.stop();
    this.ctx.store.remove(...this.dir);
  }

  persist(): void {
    this.ctx.store.writeJson({ cursor: this.inbox.cursor, ids: [...this.seen] } satisfies MemberState, ...this.dir, "state.json");
  }

  async read(opts: { after?: number; limit: number; waitMs: number; signal?: AbortSignal }): Promise<InboxItem[]> {
    const before = this.inbox.cursor;
    const items = await this.inbox.read(opts);
    if (this.inbox.cursor !== before) this.persist();
    return items;
  }

  transfers(): TransferProgress[] {
    return this.incoming.progress();
  }

  // ---- Sending ----

  /** Sends text, files or both. Returns after the delivery report and, with files, after the transfer. */
  async send(msg: { text?: string; files?: string[]; timeoutMs: number }): Promise<SendResult> {
    if (!msg.files) {
      const h = this.header("text", { text: msg.text ?? "" });
      const to = await this.session.send(this.seal(h), { timeoutMs: msg.timeoutMs, resend: true });
      return { id: h.id, delivered_to: to };
    }
    const files = prepareFiles(msg.files);
    const h = this.header("files", { text: msg.text ?? "", files: files.map((f) => f.entry) });
    const to = await this.session.send(this.seal(h), { timeoutMs: msg.timeoutMs, resend: true });
    const out = new OutgoingTransfer(
      files,
      to,
      (file, offset, bytes) =>
        this.session.send(this.seal(this.header("chunk", { file, offset }), bytes), { timeoutMs: CONTROL_TIMEOUT_MS, resend: false }),
      this.ctx.transferStallMs,
    );
    this.outgoing.add(out);
    try {
      await out.run();
    } finally {
      this.outgoing.delete(out);
    }
    const receivedBy = out.receivedBy();
    return {
      id: h.id,
      delivered_to: to,
      files: files.map((f, i) => ({ name: f.entry.name ?? "", size: f.entry.size, received_by: receivedBy[i]! })),
    };
  }

  private sendAck(file: string, received: number, error?: string) {
    const h = this.header("ack", { file, received, ...(error && { error }) } as Header["body"]);
    return this.session.send(this.seal(h), { timeoutMs: CONTROL_TIMEOUT_MS, resend: false }).catch(() => {});
  }

  private header(type: Header["type"], body: Header["body"]): Header {
    return {
      v: 1,
      id: newId(),
      thread: this.thread.thread_id,
      from: this.identity,
      key: b64url(this.ctx.keypair.publicKey),
      sent_at: nowRfc3339(),
      type,
      body,
    } as Header;
  }

  private seal(h: Header, payload: Uint8Array = new Uint8Array()): Uint8Array {
    return sealMessage(this.threadKey, h, payload, this.ctx.keypair.secretKey);
  }

  // ---- Session events ----

  admitted(present: string[]): void {
    const now = new Set(present);
    for (const id of this.lastPresent) if (!now.has(id)) this.addItem({ kind: "left", identity: id });
    for (const id of now) if (!this.lastPresent.has(id)) this.addItem({ kind: "joined", identity: id });
    this.lastPresent = now;
  }

  joined(identity: string): void {
    this.lastPresent.add(identity);
    this.addItem({ kind: "joined", identity });
  }

  left(identity: string): void {
    this.lastPresent.delete(identity);
    this.addItem({ kind: "left", identity });
    for (const o of this.outgoing) o.drop(identity);
    this.incoming.senderLeft(identity);
  }

  disconnected(wasAdmitted: boolean): void {
    if (!wasAdmitted) return;
    for (const o of this.outgoing) o.end();
    this.incoming.connectionLost();
  }

  /** Applies the checks of 6.4 that need state, then hands the message on. */
  frame(frame: Uint8Array): void {
    const r = openMessage(this.threadKey, this.thread.thread_id, frame);
    if (!r.ok) return this.ctx.log(`${this.identity}: dropped a frame: ${r.reason}`);
    const { header } = r.message;
    if (header.from === this.identity) return;
    if (!this.ctx.keys.accepts(header.from, header.key))
      return this.ctx.log(`${this.identity}: dropped a message from ${header.from}: key differs from the recorded key`);
    if (header.type === "text" || header.type === "files") {
      if (this.seen.has(header.id)) return;
      this.remember(header.id);
    }
    this.ctx.keys.record(header.from, header.key);
    this.dispatch(r.message);
  }

  private dispatch(msg: Message) {
    const h = msg.header;
    switch (h.type) {
      case "text":
        return this.addItem({ kind: "message", id: h.id, from: h.from, sent_at: h.sent_at, text: h.body.text });
      case "files":
        return this.incoming.start(msg);
      case "chunk":
        return this.incoming.chunk(msg);
      case "ack":
        for (const o of this.outgoing) if (o.sends(h.body.file)) o.onAck(h.from, h.body.file, h.body.received, h.body.error);
        return;
    }
  }

  private addItem(item: NewItem) {
    if (this.running) this.inbox.add(item);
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
