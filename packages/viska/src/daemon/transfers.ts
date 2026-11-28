// Sending messages, and file transfer (protocol section 7).
import { closeSync, constants, fstatSync, openSync, readSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { sha256 } from "@noble/hashes/sha2";
import { hex, utf8 } from "../wire/encoding";
import { CHUNK_SIZE, MAX_FILE_NAME, MAX_FILES, MAX_FILES_TOTAL, newId, type FileEntry, type Message } from "../wire/message";
import type { Sender } from "./api";
import type { Daemon } from "./daemon";
import { ApiError } from "./errors";
import type { Member, TransferHooks } from "./member";

export const WINDOW = 4;
export const STALL_MS = 60_000;
const CONTROL_TIMEOUT_MS = 10_000;

type Hasher = ReturnType<typeof sha256.create>;

interface LocalFile {
  path: string;
  entry: FileEntry;
}

// ---- Outgoing ----

interface Receiver {
  received: Map<string, number>;
  /** The last ack, or when the receiver last fell behind after being caught up. */
  lastAck: number;
}

class Outgoing {
  receivers = new Map<string, Receiver>();
  /** Identities that confirmed each whole file. */
  confirmed = new Map<string, Set<string>>();
  chunksSent = 0;
  private wake: (() => void) | null = null;
  private timer: ReturnType<typeof setInterval>;
  ended = false;

  constructor(
    readonly member: Member,
    readonly files: LocalFile[],
    receivers: string[],
    private stallMs: number,
  ) {
    const now = Date.now();
    for (const r of receivers) this.receivers.set(r, { received: new Map(), lastAck: now });
    for (const f of files) {
      this.confirmed.set(f.entry.id, new Set());
      // A file of 0 bytes is complete without chunks.
      if (f.entry.size === 0) for (const r of receivers) this.confirmed.get(f.entry.id)!.add(r);
    }
    this.timer = setInterval(() => this.checkStalled(), 1000);
  }

  has(fileId: string): boolean {
    return this.confirmed.has(fileId);
  }

  private chunksAcked(r: Receiver): number {
    let n = 0;
    for (const f of this.files) {
      const got = r.received.get(f.entry.id) ?? 0;
      n += got >= f.entry.size ? Math.ceil(f.entry.size / CHUNK_SIZE) : Math.floor(got / CHUNK_SIZE);
    }
    return n;
  }

  private complete(r: Receiver): boolean {
    return this.files.every((f) => (r.received.get(f.entry.id) ?? 0) >= f.entry.size);
  }

  /** Counts a chunk as sent. A receiver that was caught up starts its stall clock now. */
  sent() {
    const now = Date.now();
    for (const r of this.receivers.values()) if (this.chunksAcked(r) === this.chunksSent) r.lastAck = now;
    this.chunksSent++;
  }

  /** Whether a chunk may go out: fewer than WINDOW unacknowledged chunks for every receiver. */
  canSend(): boolean {
    for (const r of this.receivers.values()) if (this.chunksSent - this.chunksAcked(r) >= WINDOW) return false;
    return true;
  }

  done(): boolean {
    return this.ended || [...this.receivers.values()].every((r) => this.complete(r));
  }

  onAck(from: string, file: string, received: number, error?: string) {
    const r = this.receivers.get(from);
    if (!r) return;
    if (error) {
      this.drop(from);
      return;
    }
    const f = this.files.find((x) => x.entry.id === file)!;
    r.received.set(file, Math.min(received, f.entry.size));
    r.lastAck = Date.now();
    if (received >= f.entry.size) this.confirmed.get(file)!.add(from);
    this.poke();
  }

  drop(identity: string) {
    if (this.receivers.delete(identity)) this.poke();
  }

  end() {
    this.ended = true;
    this.poke();
  }

  private checkStalled() {
    const now = Date.now();
    // Only a receiver that owes acks can stall; one that is caught up waits on the others.
    for (const [id, r] of this.receivers)
      if (this.chunksAcked(r) < this.chunksSent && now - r.lastAck > this.stallMs) this.drop(id);
  }

  poke() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  changed(): Promise<void> {
    return new Promise((resolve) => (this.wake = resolve));
  }

  close() {
    clearInterval(this.timer);
  }
}

// ---- Incoming ----

interface IncomingFile {
  entry: FileEntry;
  part: string;
  final: string;
  fd: number | null;
  received: number;
  hasher: Hasher;
  done: boolean;
}

class Incoming {
  lastChunk = Date.now();
  constructor(
    readonly member: Member,
    readonly msg: Message,
    readonly files: Map<string, IncomingFile>,
  ) {}
}

export class Transfers implements TransferHooks, Sender {
  private outgoing = new Set<Outgoing>();
  private incoming = new Map<Member, Map<string, Incoming>>();
  private stallTimer: ReturnType<typeof setInterval>;

  constructor(private stallMs = STALL_MS) {
    this.stallTimer = setInterval(() => this.checkStalled(), 1000);
  }

  stop() {
    clearInterval(this.stallTimer);
  }

  // ---- Sender ----

  async send(daemon: Daemon, thread: string, handle: string, msg: { text?: string; files?: string[]; timeoutMs: number }) {
    const member = daemon.getMember(thread, handle);
    if (!msg.files) {
      const header = member.header("text", { text: msg.text ?? "" });
      const to = await member.sendFrame(member.frame(header), msg.timeoutMs);
      return { id: header.id, delivered_to: to };
    }

    const files = prepareFiles(msg.files);
    const header = member.header("files", { text: msg.text ?? "", files: files.map((f) => f.entry) });
    const to = await member.sendFrame(member.frame(header), msg.timeoutMs);
    const out = new Outgoing(member, files, to, this.stallMs);
    this.outgoing.add(out);
    try {
      await this.pump(out);
    } finally {
      out.close();
      this.outgoing.delete(out);
    }
    return {
      id: header.id,
      delivered_to: to,
      files: files.map((f) => ({
        name: f.entry.name ?? "",
        size: f.entry.size,
        received_by: [...out.confirmed.get(f.entry.id)!].sort(),
      })),
    };
  }

  private async pump(out: Outgoing) {
    const inFlight: Promise<unknown>[] = [];
    for (const f of out.files) {
      if (f.entry.size === 0) continue;
      const fd = openSync(f.path, "r");
      try {
        for (let offset = 0; offset < f.entry.size; offset += CHUNK_SIZE) {
          while (!out.canSend() && !out.done()) await out.changed();
          if (out.done()) return;
          const len = Math.min(CHUNK_SIZE, f.entry.size - offset);
          const buf = new Uint8Array(len);
          readFully(fd, buf, offset);
          const header = out.member.header("chunk", { file: f.entry.id, offset });
          out.sent();
          inFlight.push(out.member.sendFrame(out.member.frame(header, buf), CONTROL_TIMEOUT_MS, true).catch(() => out.end()));
          if (inFlight.length > 64) await Promise.all(inFlight.splice(0, 32));
        }
      } finally {
        closeSync(fd);
      }
    }
    while (!out.done()) await out.changed();
  }

  transfers(daemon: Daemon, thread: string, handle: string) {
    const member = daemon.getMember(thread, handle);
    return [...(this.incoming.get(member)?.values() ?? [])].map((t) => ({
      id: t.msg.header.id,
      from: t.msg.header.from,
      files: [...t.files.values()].map((f) => {
        const o: { name?: string; size: number; received: number } = { size: f.entry.size, received: f.received };
        if (f.entry.name !== undefined) o.name = f.entry.name;
        return o;
      }),
    }));
  }

  // ---- Hooks from members ----

  onMessage(member: Member, msg: Message): void {
    const h = msg.header;
    if (h.type === "ack") {
      for (const out of this.outgoing) if (out.member === member && out.has(h.body.file)) out.onAck(h.from, h.body.file, h.body.received, h.body.error);
      return;
    }
    if (h.type === "files") return this.startIncoming(member, msg);
    if (h.type === "chunk") return this.onChunk(member, msg);
  }

  onLeft(member: Member, identity: string): void {
    for (const out of this.outgoing) if (out.member === member) out.drop(identity);
    for (const t of [...(this.incoming.get(member)?.values() ?? [])])
      if (t.msg.header.from === identity) this.fail(t, "sender_left", false);
  }

  onDisconnected(member: Member): void {
    for (const out of this.outgoing) if (out.member === member) out.end();
    for (const t of [...(this.incoming.get(member)?.values() ?? [])]) this.fail(t, "connection_lost", false);
  }

  onLeave(member: Member): void {
    for (const out of this.outgoing) if (out.member === member) out.end();
    for (const t of this.incoming.get(member)?.values() ?? []) for (const f of t.files.values()) closeFile(f);
    this.incoming.delete(member);
  }

  // ---- Receiving ----

  private startIncoming(member: Member, msg: Message) {
    if (msg.header.type !== "files") return;
    const dir = member.ctx.store.ensureDir(...member.dir, "files");
    const files = new Map<string, IncomingFile>();
    const t = new Incoming(member, msg, files);
    try {
      for (const e of msg.header.body.files) {
        const final = `${dir}/${e.id}`;
        const part = `${final}.part`;
        const fd = openSync(part, constants.O_CREAT | constants.O_TRUNC | constants.O_WRONLY, 0o600);
        files.set(e.id, { entry: e, part, final, fd, received: 0, hasher: sha256.create(), done: false });
      }
    } catch (err) {
      member.ctx.log(`${member.identity}: cannot store files: ${err}`);
      this.fail(t, "storage", false);
      return;
    }
    let map = this.incoming.get(member);
    if (!map) this.incoming.set(member, (map = new Map()));
    map.set(msg.header.id, t);
    for (const f of files.values()) if (f.entry.size === 0 && !this.finishFile(t, f)) return;
    this.maybeComplete(t);
  }

  private onChunk(member: Member, msg: Message) {
    if (msg.header.type !== "chunk") return;
    const { file, offset } = msg.header.body;
    const t = [...(this.incoming.get(member)?.values() ?? [])].find((x) => x.files.has(file));
    // Accept a chunk only from the sender of the files message that lists the file.
    if (!t || t.msg.header.from !== msg.header.from) return;
    const f = t.files.get(file)!;
    if (f.done) return;
    t.lastChunk = Date.now();
    if (offset !== f.received || offset + msg.payload.length > f.entry.size) {
      // Chunks arrive in order of offset over one relay connection; anything else is a broken transfer.
      this.sendAck(t, f, "hash_mismatch");
      this.fail(t, "hash_mismatch", false);
      return;
    }
    try {
      writeFully(f.fd!, msg.payload, offset);
    } catch (err) {
      member.ctx.log(`${member.identity}: write failed: ${err}`);
      this.sendAck(t, f, "storage");
      this.fail(t, "storage", false);
      return;
    }
    f.hasher.update(msg.payload);
    f.received += msg.payload.length;
    if (f.received === f.entry.size) {
      if (!this.finishFile(t, f)) return;
      this.sendAck(t, f);
      this.maybeComplete(t);
    } else {
      this.sendAck(t, f);
    }
  }

  /** Checks the hash and moves the file into place. Returns false when the transfer failed. */
  private finishFile(t: Incoming, f: IncomingFile): boolean {
    closeFile(f);
    if (hex(f.hasher.digest()) !== f.entry.sha256) {
      this.sendAck(t, f, "hash_mismatch");
      this.fail(t, "hash_mismatch", false);
      return false;
    }
    try {
      renameSync(f.part, f.final);
    } catch {
      this.sendAck(t, f, "storage");
      this.fail(t, "storage", false);
      return false;
    }
    f.done = true;
    return true;
  }

  private maybeComplete(t: Incoming) {
    if (![...t.files.values()].every((f) => f.done)) return;
    this.incoming.get(t.member)?.delete(t.msg.header.id);
    const h = t.msg.header;
    if (h.type !== "files") return;
    t.member.addItem({
      kind: "message",
      id: h.id,
      from: h.from,
      sent_at: h.sent_at,
      text: h.body.text,
      files: h.body.files.map((e) => {
        return {
          ...(e.name !== undefined && { name: e.name }),
          ...(e.media_type !== undefined && { media_type: e.media_type }),
          size: e.size,
          path: t.files.get(e.id)!.final,
        };
      }),
    });
  }

  private sendAck(t: Incoming, f: IncomingFile, error?: "hash_mismatch" | "storage" | "stalled") {
    const body: { file: string; received: number; error?: typeof error } = { file: f.entry.id, received: f.received };
    if (error) body.error = error;
    const m = t.member;
    m.sendFrame(m.frame(m.header("ack", body as never, newId())), CONTROL_TIMEOUT_MS, true).catch(() => {});
  }

  private fail(t: Incoming, reason: "stalled" | "sender_left" | "connection_lost" | "hash_mismatch" | "storage", ack: boolean) {
    this.incoming.get(t.member)?.delete(t.msg.header.id);
    for (const f of t.files.values()) {
      if (ack && !f.done) this.sendAck(t, f, reason as "stalled");
      closeFile(f);
      rmSync(f.part, { force: true });
      rmSync(f.final, { force: true });
    }
    t.member.addItem({ kind: "transfer_failed", id: t.msg.header.id, from: t.msg.header.from, reason });
  }

  private checkStalled() {
    const now = Date.now();
    for (const map of this.incoming.values())
      for (const t of [...map.values()]) if (now - t.lastChunk > this.stallMs) this.fail(t, "stalled", true);
  }
}

function closeFile(f: IncomingFile) {
  if (f.fd !== null) {
    try {
      closeSync(f.fd);
    } catch {}
    f.fd = null;
  }
}

function readFully(fd: number, buf: Uint8Array, position: number) {
  let o = 0;
  while (o < buf.length) {
    const n = readSync(fd, buf, o, buf.length - o, position + o);
    if (n === 0) throw new Error("file shrank while sending");
    o += n;
  }
}

function writeFully(fd: number, buf: Uint8Array, position: number) {
  let o = 0;
  while (o < buf.length) o += writeSync(fd, buf, o, buf.length - o, position + o);
}

function truncateBytes(s: string, max: number): string {
  let out = "";
  let n = 0;
  for (const ch of s) {
    n += utf8(ch).length;
    if (n > max) break;
    out += ch;
  }
  return out;
}

/** Checks the paths and hashes the files. */
export function prepareFiles(paths: string[]): LocalFile[] {
  if (paths.length > MAX_FILES) throw new ApiError("too_large", `files: more than ${MAX_FILES}`);
  const out: LocalFile[] = [];
  let total = 0;
  for (const p of paths) {
    if (!isAbsolute(p)) throw new ApiError("bad_request", `files: ${p} is not an absolute path`);
    let fd: number;
    try {
      fd = openSync(p, "r");
    } catch {
      throw new ApiError("file_not_found", `files: ${p} does not exist or cannot be read`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new ApiError("file_not_found", `files: ${p} is not a regular file`);
      total += st.size;
      if (total > MAX_FILES_TOTAL) throw new ApiError("too_large", `files: over ${MAX_FILES_TOTAL} bytes in total`);
      const h = sha256.create();
      const buf = new Uint8Array(CHUNK_SIZE);
      for (let pos = 0; pos < st.size; ) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK_SIZE, st.size - pos), pos);
        if (n === 0) break;
        h.update(buf.subarray(0, n));
        pos += n;
      }
      const entry: FileEntry = { id: newId(), size: st.size, sha256: hex(h.digest()), name: truncateBytes(basename(p), MAX_FILE_NAME) };
      const type = Bun.file(p).type.split(";")[0]!;
      if (type && type !== "application/octet-stream") entry.media_type = type;
      out.push({ path: p, entry });
    } finally {
      closeSync(fd);
    }
  }
  return out;
}
