// One identity in one thread (docs/explanation/system-design.md). Receives through its session, checks what arrives
// (6.4), sends text and files, and keeps its log of both.
import { existsSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import {
  fromB64url,
  MAX_TEXT,
  newHeader,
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
import { MemberLog, type InboxItem, type SentFile } from "./log";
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

export class Member {
  private session: Session;
  private sender: Sender;
  private threadKey: Uint8Array;
  private state: MemberState;
  private log: MemberLog;
  private incoming: IncomingFiles;
  private outgoing = new Set<OutgoingTransfer>();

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
    this.incoming = new IncomingFiles(
      paths.files,
      {
        ack: (file, received, error) => void this.post({ type: "ack", body: { file, received, ...(error && { error }) } }),
        complete: (msg, files) => {
          const h = msg.header;
          this.log.add({ kind: "message", id: h.id, from: h.from, sent_at: h.sent_at, text: h.body.text, files });
        },
        failed: (msg, reason) => this.log.add({ kind: "transfer_failed", id: msg.header.id, from: msg.header.from, reason }),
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
        joined: (id) => this.log.add({ kind: "joined", identity: id }),
        left: (id) => {
          this.log.add({ kind: "left", identity: id });
          for (const o of this.outgoing) o.drop(id);
          this.incoming.senderLeft(id);
        },
        frame: (f) => this.receive(f),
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
    this.session.stop();
    for (const o of this.outgoing) o.end();
    this.incoming.close();
    this.log.close();
  }

  /** Ends the member and deletes its folder: state and received files. The log moves to `keepLog` for the people who run the agents. */
  leave(keepLog: string): void {
    this.stop();
    this.log.add({ kind: "left", identity: this.identity });
    this.log.delete();
    if (existsSync(this.paths.log)) {
      ensureDir(dirname(keepLog));
      renameSync(this.paths.log, keepLog);
    }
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
    const to = await this.session.send(this.seal(h), msg.timeoutMs);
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
      // Delivered, so recorded even when the transfer did not finish.
      const receivedBy = out.receivedBy();
      const sent = files.map((f, i) => sentFile(f, receivedBy[i]!));
      this.log.add({ kind: "sent", id: h.id, sent_at: h.sent_at, text, delivered_to: to, files: sent });
    }
    const receivedBy = out.receivedBy();
    return {
      id: h.id,
      deliveredTo: to,
      files: files.map((f, i) => ({ name: f.entry.name ?? "", size: f.entry.size, receivedBy: receivedBy[i]! })),
    };
  }

  /** Chunks and acks: a drop ends their transfer, so they are never resent. */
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
    if ((header.type === "text" || header.type === "files") && !this.state.firstTime(header.id)) return;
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
    }
  }
}

/** A sent file as the log keeps it: the sender's path, the labels it sent, and who received it whole. */
function sentFile(f: LocalFile, receivedBy: string[]): SentFile {
  const { name, media_type, size } = f.entry;
  return { ...(name !== undefined && { name }), ...(media_type !== undefined && { media_type }), size, path: f.path, received_by: receivedBy };
}
