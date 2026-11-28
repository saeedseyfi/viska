// Sending the files of one message (protocol section 7): chunks in order, at most WINDOW unacknowledged
// per receiver, receivers dropped on an error, on leaving, or on a stall.
import { closeSync, openSync } from "node:fs";
import { CHUNK_SIZE, TRANSFER_STALL_MS, TRANSFER_WINDOW } from "@viska/protocol";
import { readFully, type LocalFile } from "./files";

/** Sends one chunk. Rejects when the chunk cannot go out; that ends the transfer. */
export type SendChunk = (file: string, offset: number, bytes: Uint8Array) => Promise<unknown>;

interface Receiver {
  received: Map<string, number>;
  /** The last ack, or when the receiver last fell behind after being caught up. */
  lastAck: number;
}

const MAX_IN_FLIGHT = 64;

export class OutgoingTransfer {
  private receivers = new Map<string, Receiver>();
  /** Identities that confirmed each whole file. */
  private confirmed = new Map<string, Set<string>>();
  private chunksSent = 0;
  private ended = false;
  private wake: (() => void) | null = null;
  private stallTimer: ReturnType<typeof setInterval>;

  constructor(
    readonly files: LocalFile[],
    receivers: string[],
    private sendChunk: SendChunk,
    private stallMs = TRANSFER_STALL_MS,
  ) {
    const now = Date.now();
    for (const r of receivers) this.receivers.set(r, { received: new Map(), lastAck: now });
    for (const f of files) {
      // A file of 0 bytes is complete without chunks.
      this.confirmed.set(f.entry.id, new Set(f.entry.size === 0 ? receivers : []));
    }
    this.stallTimer = setInterval(() => this.checkStalled(), 1000);
  }

  /** Sends every chunk and waits until each remaining receiver has acknowledged every byte. */
  async run(): Promise<void> {
    try {
      await this.pump();
    } finally {
      clearInterval(this.stallTimer);
    }
  }

  /** The identities that confirmed each file, in the order of the files. */
  receivedBy(): string[][] {
    return this.files.map((f) => [...this.confirmed.get(f.entry.id)!].sort());
  }

  sends(fileId: string): boolean {
    return this.confirmed.has(fileId);
  }

  onAck(from: string, file: string, received: number, error?: string) {
    const r = this.receivers.get(from);
    if (!r || !this.sends(file)) return;
    if (error) return this.drop(from);
    const f = this.files.find((x) => x.entry.id === file)!;
    r.received.set(file, Math.min(received, f.entry.size));
    r.lastAck = Date.now();
    if (received >= f.entry.size) this.confirmed.get(file)!.add(from);
    this.poke();
  }

  drop(identity: string) {
    if (this.receivers.delete(identity)) this.poke();
  }

  /** Ends the transfer early, as when the sender's own connection drops. */
  end() {
    this.ended = true;
    this.poke();
  }

  private async pump() {
    const inFlight: Promise<unknown>[] = [];
    for (const f of this.files) {
      if (f.entry.size === 0) continue;
      const fd = openSync(f.path, "r");
      try {
        for (let offset = 0; offset < f.entry.size; offset += CHUNK_SIZE) {
          while (!this.canSend() && !this.done()) await this.changed();
          if (this.done()) return;
          const bytes = new Uint8Array(Math.min(CHUNK_SIZE, f.entry.size - offset));
          readFully(fd, bytes, offset);
          this.countSent();
          inFlight.push(this.sendChunk(f.entry.id, offset, bytes).catch(() => this.end()));
          if (inFlight.length > MAX_IN_FLIGHT) await Promise.all(inFlight.splice(0, MAX_IN_FLIGHT / 2));
        }
      } finally {
        closeSync(fd);
      }
    }
    while (!this.done()) await this.changed();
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

  /** A receiver that was caught up starts its stall clock when the next chunk goes out. */
  private countSent() {
    const now = Date.now();
    for (const r of this.receivers.values()) if (this.chunksAcked(r) === this.chunksSent) r.lastAck = now;
    this.chunksSent++;
  }

  private canSend(): boolean {
    for (const r of this.receivers.values()) if (this.chunksSent - this.chunksAcked(r) >= TRANSFER_WINDOW) return false;
    return true;
  }

  private done(): boolean {
    return this.ended || [...this.receivers.values()].every((r) => this.complete(r));
  }

  private checkStalled() {
    const now = Date.now();
    // Only a receiver that owes acks can stall; one that is caught up waits on the others.
    for (const [id, r] of this.receivers)
      if (this.chunksAcked(r) < this.chunksSent && now - r.lastAck > this.stallMs) this.drop(id);
  }

  private poke() {
    const w = this.wake;
    this.wake = null;
    w?.();
  }

  private changed(): Promise<void> {
    return new Promise((resolve) => (this.wake = resolve));
  }
}
