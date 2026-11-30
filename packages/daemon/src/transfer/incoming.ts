// Receiving the files of messages (protocol section 7): chunks written at their offsets, acks after each,
// hashes checked, and partial files deleted when a transfer fails.
import { closeSync, constants, existsSync, openSync, renameSync } from "node:fs";
import { join } from "node:path";
import { ACK_ERRORS, hex, sha256Hasher, TRANSFER_STALL_MS, type AckError, type FileEntry, type MessageOf } from "@viska/protocol";
import { ensureDir, remove } from "../state/files";
import { writeFully } from "./files";

type FilesMessage = MessageOf<"files">;

/** Why an incoming transfer failed: an error the receiver acknowledges to the sender, or the sender or connection going away. */
export const FAIL_REASONS = [...ACK_ERRORS, "sender_left", "connection_lost"] as const;
export type FailReason = (typeof FAIL_REASONS)[number];

export interface ReceivedFile {
  name?: string;
  media_type?: string;
  size: number;
  path: string;
}

export interface IncomingEvents {
  ack(file: string, received: number, error?: AckError): void;
  /** Every file of the message arrived and checked out. */
  complete(msg: FilesMessage, files: ReceivedFile[]): void;
  failed(msg: FilesMessage, reason: FailReason): void;
  log(msg: string): void;
}

interface FileState {
  entry: FileEntry;
  part: string;
  final: string;
  fd: number | null;
  received: number;
  hasher: ReturnType<typeof sha256Hasher>;
  done: boolean;
}

interface Transfer {
  msg: FilesMessage;
  files: Map<string, FileState>;
  lastChunk: number;
}

export interface TransferProgress {
  id: string;
  from: string;
  files: { name?: string; size: number; received: number }[];
}

/**
 * The incoming transfers of one member. Files go to `dir/<sender identity>/<file id>`. File ids are
 * chosen by the sender and every member sees them, so storing under the sender keeps one member from
 * writing over or deleting another member's files with a reused id. A sender cannot reuse its own id
 * either: a files message is refused when one of its ids is stored already or still arriving.
 */
export class IncomingFiles {
  private transfers = new Map<string, Transfer>();
  private stallTimer: ReturnType<typeof setInterval>;

  constructor(
    private dir: string,
    private events: IncomingEvents,
    private stallMs = TRANSFER_STALL_MS,
  ) {
    this.stallTimer = setInterval(() => this.checkStalled(), 1000);
  }

  start(msg: FilesMessage) {
    const from = msg.header.from;
    const dir = join(this.dir, from);
    const reused = msg.header.body.files.filter((e) => this.find(from, e.id) || existsSync(join(dir, e.id)));
    if (reused.length > 0) {
      // Accepting it would write over a file already delivered, or tangle two transfers' chunks.
      // Nothing was opened, so nothing is deleted; the sender hears why it was refused.
      this.events.log(`refused files message ${msg.header.id} from ${from}: file id ${reused[0]!.id} is already in use`);
      for (const e of reused) this.events.ack(e.id, 0, "id_in_use");
      return this.events.failed(msg, "id_in_use");
    }
    const t: Transfer = { msg, files: new Map(), lastChunk: Date.now() };
    try {
      ensureDir(dir);
      for (const e of msg.header.body.files) {
        const final = join(dir, e.id);
        const part = `${final}.part`;
        const fd = openSync(part, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, 0o600);
        t.files.set(e.id, { entry: e, part, final, fd, received: 0, hasher: sha256Hasher(), done: false });
      }
    } catch (err) {
      this.events.log(`cannot store files: ${err}`);
      return this.fail(t, "storage");
    }
    this.transfers.set(msg.header.id, t);
    for (const f of t.files.values()) if (f.entry.size === 0 && !this.finishFile(t, f)) return;
    this.maybeComplete(t);
  }

  chunk(msg: MessageOf<"chunk">) {
    const { file, offset } = msg.header.body;
    // Accept a chunk only from the sender of the files message that lists the file.
    const t = this.find(msg.header.from, file);
    if (!t) return;
    const f = t.files.get(file)!;
    if (f.done) return;
    t.lastChunk = Date.now();
    if (offset !== f.received || offset + msg.payload.length > f.entry.size) {
      // Chunks arrive in order over one relay connection; anything else is a broken transfer.
      return this.fail(t, "hash_mismatch", f);
    }
    try {
      writeFully(f.fd!, msg.payload, offset);
    } catch (err) {
      this.events.log(`write failed: ${err}`);
      return this.fail(t, "storage", f);
    }
    f.hasher.update(msg.payload);
    f.received += msg.payload.length;
    if (f.received < f.entry.size) return this.events.ack(file, f.received);
    if (!this.finishFile(t, f)) return;
    this.events.ack(file, f.received);
    this.maybeComplete(t);
  }

  senderLeft(identity: string) {
    for (const t of [...this.transfers.values()]) if (t.msg.header.from === identity) this.fail(t, "sender_left");
  }

  connectionLost() {
    for (const t of [...this.transfers.values()]) this.fail(t, "connection_lost");
  }

  progress(): TransferProgress[] {
    return [...this.transfers.values()].map((t) => ({
      id: t.msg.header.id,
      from: t.msg.header.from,
      files: [...t.files.values()].map((f) => ({
        ...(f.entry.name !== undefined && { name: f.entry.name }),
        size: f.entry.size,
        received: f.received,
      })),
    }));
  }

  /** Stops without reporting and deletes the files of unfinished transfers, which cannot resume. */
  close() {
    clearInterval(this.stallTimer);
    for (const t of this.transfers.values()) discard(t);
    this.transfers.clear();
  }

  /** The transfer from `from` that lists `file`; start keeps it to at most one. */
  private find(from: string, file: string): Transfer | undefined {
    for (const t of this.transfers.values()) if (t.msg.header.from === from && t.files.has(file)) return t;
  }

  /** Returns false when the transfer failed. */
  private finishFile(t: Transfer, f: FileState): boolean {
    closeFile(f);
    if (hex(f.hasher.digest()) !== f.entry.sha256) {
      this.fail(t, "hash_mismatch", f);
      return false;
    }
    try {
      renameSync(f.part, f.final);
    } catch (err) {
      this.events.log(`cannot move a received file into place: ${err}`);
      this.fail(t, "storage", f);
      return false;
    }
    f.done = true;
    return true;
  }

  private maybeComplete(t: Transfer) {
    if (![...t.files.values()].every((f) => f.done)) return;
    this.transfers.delete(t.msg.header.id);
    this.events.complete(
      t.msg,
      t.msg.header.body.files.map((e) => ({
        ...(e.name !== undefined && { name: e.name }),
        ...(e.media_type !== undefined && { media_type: e.media_type }),
        size: e.size,
        path: t.files.get(e.id)!.final,
      })),
    );
  }

  /**
   * Ends a transfer and deletes its files. A failure the sender should hear of (an ack error)
   * is acknowledged for `file`, or for every unfinished file when no single one caused it,
   * including files that were never opened.
   */
  private fail(t: Transfer, reason: FailReason, file?: FileState) {
    this.transfers.delete(t.msg.header.id);
    const ackError = ACK_ERRORS.find((e) => e === reason);
    if (ackError)
      for (const e of t.msg.header.body.files) {
        const f = t.files.get(e.id);
        if (file ? f === file : !f?.done) this.events.ack(e.id, f?.received ?? 0, ackError);
      }
    discard(t);
    this.events.failed(t.msg, reason);
  }

  private checkStalled() {
    const now = Date.now();
    for (const t of [...this.transfers.values()]) if (now - t.lastChunk > this.stallMs) this.fail(t, "stalled");
  }
}

/** Closes a transfer's files and deletes them, finished or not. */
function discard(t: Transfer) {
  for (const f of t.files.values()) {
    closeFile(f);
    remove(f.part);
    remove(f.final);
  }
}

function closeFile(f: FileState) {
  if (f.fd === null) return;
  closeSync(f.fd);
  f.fd = null;
}
