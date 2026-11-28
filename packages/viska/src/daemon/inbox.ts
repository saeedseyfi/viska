// A member's inbox: items with a seq, a read cursor, and waiters for long reads.
import { nowRfc3339 } from "../wire/message";
import type { Store } from "./store";

export interface ReceivedFile {
  name?: string;
  media_type?: string;
  size: number;
  path: string;
}

export type InboxItem =
  | { seq: number; kind: "message"; at: string; id: string; from: string; sent_at: string; text: string; files?: ReceivedFile[] }
  | { seq: number; kind: "joined"; at: string; identity: string }
  | { seq: number; kind: "left"; at: string; identity: string }
  | {
      seq: number;
      kind: "transfer_failed";
      at: string;
      id: string;
      from: string;
      reason: "stalled" | "sender_left" | "connection_lost" | "hash_mismatch" | "storage";
    };

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewItem = DistributiveOmit<InboxItem, "seq" | "at">;

export class Inbox {
  private items: InboxItem[] = [];
  private waiters = new Set<() => void>();
  cursor = 0;

  constructor(
    private store: Store,
    private dir: string[],
    cursor: number,
  ) {
    this.cursor = cursor;
    for (const line of store.readLines(...dir, "inbox.jsonl")) {
      try {
        this.items.push(JSON.parse(line));
      } catch {
        // A torn last line after a crash; skip it.
      }
    }
  }

  get lastSeq(): number {
    return this.items.at(-1)?.seq ?? 0;
  }

  add(item: NewItem): InboxItem {
    const { kind, ...rest } = item;
    const full = { seq: this.lastSeq + 1, kind, at: nowRfc3339(), ...rest } as InboxItem;
    this.store.append(JSON.stringify(full), ...this.dir, "inbox.jsonl");
    this.items.push(full);
    for (const w of this.waiters) w();
    return full;
  }

  /** Items after `after`, at most `limit`. */
  slice(after: number, limit: number): InboxItem[] {
    // Items are ordered by seq; find the first one after `after`.
    let lo = 0;
    let hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.items[mid]!.seq <= after) lo = mid + 1;
      else hi = mid;
    }
    return this.items.slice(lo, lo + limit);
  }

  /**
   * Reads per the Local API: without `after`, unread items, marking them read.
   * Waits up to `waitMs` (Infinity for forever) when nothing is new.
   */
  async read(opts: { after?: number; limit: number; waitMs: number; signal?: AbortSignal }): Promise<InboxItem[]> {
    const from = () => opts.after ?? this.cursor;
    let items = this.slice(from(), opts.limit);
    if (items.length === 0 && opts.waitMs > 0) {
      await this.waitForNew(opts.waitMs, opts.signal);
      items = this.slice(from(), opts.limit);
    }
    if (opts.after === undefined && items.length > 0) this.cursor = items.at(-1)!.seq;
    return items;
  }

  private waitForNew(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = () => {
        this.waiters.delete(done);
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolve();
      };
      this.waiters.add(done);
      if (Number.isFinite(ms)) timer = setTimeout(done, ms);
      signal?.addEventListener("abort", done);
    });
  }

  /** Wakes every waiter, for a member that leaves. */
  close(): void {
    for (const w of [...this.waiters]) w();
  }
}
