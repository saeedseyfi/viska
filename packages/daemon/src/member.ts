// One identity in one thread (docs/explanation/system-design.md). Receives through its session, checks what arrives
// (6.4), sends text and files, keeps its log of both, and catches up with the others after time away (6.6).
import {
  fromB64url,
  MAX_PAST_MS,
  MAX_TEXT,
  newHeader,
  nowRfc3339,
  openMessage,
  sealMessage,
  type Body,
  type Header,
  type Keypair,
  type Message,
  type MessageOf,
  type Sender,
  type ThreadFile,
  utf8,
} from "@viska/protocol";
import { DaemonError } from "./errors";
import { MemberLog, type InboxItem, type SentEntry, type SentFile } from "./log";
import { Session, type Dialer } from "./session";
import { ensureDir, remove } from "./state/files";
import type { KnownKeys } from "./state/keys";
import type { MemberLayout } from "./state/layout";
import { MemberState } from "./state/member-state";
import { prepareFiles, type LocalFile } from "./transfer/files";
import { IncomingFiles, type TransferProgress } from "./transfer/incoming";
import { OutgoingTransfer } from "./transfer/outgoing";

export interface MemberContext {
  keypair: Keypair;
  keys: KnownKeys;
  dial: Dialer;
  log(msg: string): void;
  transferStallMs?: number;
}

export interface SendResult {
  id: string;
  /** The members the relay passed the message to. */
  deliveredTo: string[];
  /** With files: who received each file whole. */
  files?: { name: string; size: number; receivedBy: string[] }[];
}

/** How long a member waits to gather the reasons to ask for a catch-up into one request. */
const SYNC_DELAY_MS = 200;
/** How long a resend waits for a relay connection. */
const RESEND_TIMEOUT_MS = 30_000;
/** Messages this close to the receivers' age limit (6.4) are not resent: they would be dropped on arrival. */
const RESEND_AGE_MARGIN_MS = 3600_000;

export class Member {
  private session: Session;
  private sender: Sender;
  private threadKey: Uint8Array;
  private state: MemberState;
  private log: MemberLog;
  private incoming: IncomingFiles;
  private outgoing = new Set<OutgoingTransfer>();
  private syncTimer?: ReturnType<typeof setTimeout>;
  /** Resends run one at a time, in the order asked for. */
  private resends: Promise<void> = Promise.resolve();
  /** Ids queued for a resend, so that two requests close together send a message once. */
  private resending = new Set<string>();

  constructor(
    private ctx: MemberContext,
    readonly thread: ThreadFile,
    readonly handle: string,
    readonly identity: string,
    private paths: MemberLayout,
  ) {
    ensureDir(paths.dir);
    this.sender = { identity, publicKey: ctx.keypair.publicKey };
    this.threadKey = fromB64url(thread.key);
    this.state = new MemberState(paths.state);
    this.log = new MemberLog(paths.log, this.state);
    // A member from before catch-up existed joined no later than its first log entry.
    this.state.joinedAt ??= this.log.firstAt ?? nowRfc3339();
    this.incoming = new IncomingFiles(
      paths.files,
      {
        ack: (file, received, error) => void this.post({ type: "ack", body: { file, received, ...(error && { error }) } }),
        complete: (msg, files) => {
          const h = msg.header;
          this.log.add({ kind: "message", id: h.id, from: h.from, sent_at: h.sent_at, text: h.body.text, files });
        },
        failed: (msg, reason) => {
          // The message never reached the inbox, so a resend of it is welcome (6.6).
          this.state.forget(msg.header.id);
          this.log.add({ kind: "transfer_failed", id: msg.header.id, from: msg.header.from, reason });
        },
        log: (m) => ctx.log(`${identity}: ${m}`),
      },
      ctx.transferStallMs,
    );
    this.session = new Session({
      relay: thread.relay,
      threadId: thread.thread_id,
      identity,
      keypair: ctx.keypair,
      dial: ctx.dial,
      log: ctx.log,
      listener: {
        joined: (id) => {
          this.log.add({ kind: "joined", identity: id });
          // It may hold messages sent while this member was away.
          this.requestSync();
        },
        left: (id) => {
          this.log.add({ kind: "left", identity: id });
          for (const o of this.outgoing) o.drop(id);
          this.incoming.senderLeft(id);
        },
        frame: (f) => this.receive(f),
        connected: () => this.requestSync(),
        disconnected: () => {
          for (const o of this.outgoing) o.end();
          this.incoming.connectionLost();
        },
      },
    });
  }

  get connected(): boolean {
    return this.session.connected;
  }

  get present(): Set<string> {
    return this.session.present;
  }

  start(): void {
    this.session.start();
  }

  /** Stops the connection; the member stays joined on disk. */
  stop(): void {
    clearTimeout(this.syncTimer);
    this.session.stop();
    for (const o of this.outgoing) o.end();
    this.incoming.close();
    this.log.close();
  }

  /** Ends the member and deletes its folder: log, state and received files. */
  leave(): void {
    this.stop();
    this.log.delete();
    remove(this.paths.dir);
  }

  reconnect(): void {
    this.session.drop();
  }

  read(opts: { after?: number; limit: number; waitMs: number; signal?: AbortSignal }): Promise<InboxItem[]> {
    return this.log.read(opts);
  }

  transfers(): TransferProgress[] {
    return this.incoming.progress();
  }

  /** Sends text, files or both. Returns after the delivery report and, with files, after the transfer. */
  async send(msg: { text?: string; files?: string[]; timeoutMs: number }): Promise<SendResult> {
    if (msg.text === undefined && msg.files === undefined) throw new DaemonError("bad_request", "text: needs text, files or both");
    if (msg.text !== undefined && utf8(msg.text).length > MAX_TEXT) throw new DaemonError("too_large", `text: over ${MAX_TEXT} bytes`);
    if (msg.files !== undefined && msg.files.length === 0) throw new DaemonError("bad_request", "files: empty");
    const text = msg.text ?? "";
    if (!msg.files) {
      const h = this.header({ type: "text", body: { text } });
      const to = await this.session.send(this.seal(h), msg.timeoutMs);
      this.log.add({ kind: "sent", id: h.id, sent_at: h.sent_at, text, delivered_to: to });
      return { id: h.id, deliveredTo: to };
    }
    const files = prepareFiles(msg.files);
    const h = this.header({ type: "files", body: { text, files: files.map((f) => f.entry) } });
    const { to, receivedBy } = await this.transfer(h, files, msg.timeoutMs, (to, receivedBy) => {
      // Delivered, so recorded even when the transfer did not finish.
      const sent = files.map((f, i) => sentFile(f, receivedBy[i]!));
      this.log.add({ kind: "sent", id: h.id, sent_at: h.sent_at, text, delivered_to: to, files: sent });
    });
    return {
      id: h.id,
      deliveredTo: to,
      files: files.map((f, i) => ({ name: f.entry.name ?? "", size: f.entry.size, receivedBy: receivedBy[i]! })),
    };
  }

  /** Sends a files message, then its files to those the relay passed it to. `done` runs when the transfer ends, finished or not. */
  private async transfer(
    h: Header,
    files: LocalFile[],
    timeoutMs: number,
    done: (to: string[], receivedBy: string[][]) => void,
  ): Promise<{ to: string[]; receivedBy: string[][] }> {
    const to = await this.session.send(this.seal(h), timeoutMs);
    const out = new OutgoingTransfer(
      files,
      to,
      (file, offset, bytes) => this.post({ type: "chunk", body: { file, offset } }, bytes),
      this.ctx.transferStallMs,
    );
    this.outgoing.add(out);
    try {
      await out.run();
    } finally {
      this.outgoing.delete(out);
      done(to, out.receivedBy());
    }
    return { to, receivedBy: out.receivedBy() };
  }

  /** Asks the others for what this member missed (6.6), once for a burst of reasons. */
  private requestSync() {
    clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      if (this.session.connected) void this.post({ type: "sync", body: { since: this.state.joinedAt! } });
    }, SYNC_DELAY_MS);
  }

  /** Another member caught up: queues what this member sent since `since` that it did not receive whole. */
  private answerSync(from: string, since: string) {
    const floor = Date.now() - MAX_PAST_MS + RESEND_AGE_MARGIN_MS;
    for (const e of this.log.missedBy(from, Math.max(Date.parse(since), floor))) {
      if (this.resending.has(e.id)) continue;
      this.resending.add(e.id);
      this.resends = this.resends
        .then(() => this.resend(e))
        .catch((err) => this.ctx.log(`${this.identity}: could not resend ${e.id}: ${err instanceof Error ? err.message : err}`))
        .finally(() => this.resending.delete(e.id));
    }
  }

  /** Sends a logged message again, with its id and time, so those who hold it drop the repeat (6.4). */
  private async resend(e: SentEntry): Promise<void> {
    const again = (msg: Body): Header => ({ ...this.header(msg), id: e.id, sent_at: e.sent_at }) as Header;
    if (!e.files) {
      const to = await this.session.send(this.seal(again({ type: "text", body: { text: e.text } })), RESEND_TIMEOUT_MS);
      this.log.add({ kind: "resent", id: e.id, delivered_to: to });
      return;
    }
    // The files must still be what was sent: same paths, same bytes.
    const files = prepareFiles(e.files.map((f) => f.path));
    for (const [i, f] of files.entries()) {
      const was = e.files[i]!;
      if (!was.sha256 || was.sha256 !== f.entry.sha256)
        return this.ctx.log(`${this.identity}: not resending ${e.id}: ${f.path} changed since it was sent`);
      // Keep the labels the message first carried.
      f.entry = {
        id: f.entry.id,
        size: f.entry.size,
        sha256: f.entry.sha256,
        ...(was.name !== undefined && { name: was.name }),
        ...(was.media_type !== undefined && { media_type: was.media_type }),
      };
    }
    const h = again({ type: "files", body: { text: e.text, files: files.map((f) => f.entry) } });
    await this.transfer(h, files, RESEND_TIMEOUT_MS, (to, receivedBy) =>
      this.log.add({ kind: "resent", id: e.id, delivered_to: to, files: receivedBy.map((r) => ({ received_by: r })) }),
    );
  }

  /** Chunks, acks and catch-up requests: a drop ends what they belong to, so they are never resent. */
  private post(msg: Body, payload?: Uint8Array): Promise<boolean> {
    return this.session.post(this.seal(this.header(msg), payload));
  }

  private header(msg: Body): Header {
    return newHeader(this.sender, this.thread.thread_id, msg);
  }

  private seal(h: Header, payload: Uint8Array = new Uint8Array()): Uint8Array {
    return sealMessage(this.threadKey, h, payload, this.ctx.keypair.secretKey);
  }

  /** Opens a frame and applies the checks of 6.4 that need state, then hands the message on. */
  private receive(frame: Uint8Array) {
    const r = openMessage(this.threadKey, this.thread.thread_id, frame);
    if (!r.ok) return this.ctx.log(`${this.identity}: dropped a frame: ${r.reason}`);
    const { header } = r.message;
    if (header.from === this.identity) return;
    if (!this.ctx.keys.accepts(header.from, header.key))
      return this.ctx.log(`${this.identity}: dropped a message from ${header.from}: key differs from the recorded key`);
    if ((header.type === "text" || header.type === "files") && !this.state.firstTime(header.id)) {
      // A repeat of files this member holds or is receiving: tell the sender, so it does not wait on chunk acks (7).
      if (header.type === "files")
        for (const f of header.body.files) void this.post({ type: "ack", body: { file: f.id, received: 0, error: "duplicate" } });
      return;
    }
    this.ctx.keys.record(header.from, header.key);
    this.dispatch(r.message);
  }

  private dispatch(msg: Message) {
    const h = msg.header;
    switch (h.type) {
      case "text":
        return void this.log.add({ kind: "message", id: h.id, from: h.from, sent_at: h.sent_at, text: h.body.text });
      case "files":
        return this.incoming.start(msg as MessageOf<"files">);
      case "chunk":
        return this.incoming.chunk(msg as MessageOf<"chunk">);
      case "ack":
        for (const o of this.outgoing) o.onAck(h.from, h.body.file, h.body.received, h.body.error);
        return;
      case "sync":
        return this.answerSync(h.from, h.body.since);
    }
  }
}

/** A sent file as the log keeps it: the sender's path, the labels it sent, and who received it whole. */
function sentFile(f: LocalFile, receivedBy: string[]): SentFile {
  const { name, media_type, size, sha256 } = f.entry;
  return { ...(name !== undefined && { name }), ...(media_type !== undefined && { media_type }), size, sha256, path: f.path, received_by: receivedBy };
}
