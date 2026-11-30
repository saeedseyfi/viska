// A member's log: every message it sent and everything that reached it, in one order by seq.
// Agents read the received part as their inbox; sent entries are for the people who run them.
import { nowRfc3339 } from "@viska/protocol";
import { appendLine, readLines } from "./state/files";
import type { MemberState } from "./state/member-state";
import type { FailReason, ReceivedFile } from "./transfer/incoming";

/** A file of a sent message: the path the agent gave, and who received it whole. */
export interface SentFile {
  name?: string;
  media_type?: string;
  size: number;
  /** The hash sent, so a resend can tell whether the file at `path` changed. Absent in entries written before resends existed. */
  sha256?: string;
  path: string;
  received_by: string[];
}

/** What the inbox shows: the items of local-api.yaml. */
export type InboxItem =
  | { seq: number; kind: "message"; at: string; id: string; from: string; sent_at: string; text: string; files?: ReceivedFile[] }
  | { seq: number; kind: "joined"; at: string; identity: string }
  | { seq: number; kind: "left"; at: string; identity: string }
  | { seq: number; kind: "transfer_failed"; at: string; id: string; from: string; reason: FailReason };

/** A message the member sent, written once the relay reported delivery and any transfer ended. */
export type SentEntry = {
  seq: number;
  kind: "sent";
  at: string;
  id: string;
  sent_at: string;
  text: string;
  delivered_to: string[];
  files?: SentFile[];
};

/** A message sent again when a member caught up (6.6), with who it reached this time. */
export type ResentEntry = {
  seq: number;
  kind: "resent";
  at: string;
  id: string;
  delivered_to: string[];
  files?: { received_by: string[] }[];
};

export type LogEntry = InboxItem | SentEntry | ResentEntry;

/** The kinds agents see in their inbox. */
export const INBOX_KINDS = ["message", "joined", "left", "transfer_failed"] as const satisfies readonly InboxItem["kind"][];

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
export type NewEntry = DistributiveOmit<LogEntry, "seq" | "at">;

const gotAll = (identity: string, deliveredTo: string[], files?: { received_by: string[] }[]) =>
  deliveredTo.includes(identity) && (files ?? []).every((f) => f.received_by.includes(identity));

const inInbox = (e: LogEntry): e is InboxItem => e.kind !== "sent" && e.kind !== "resent";

export class MemberLog {
  private entries: LogEntry[] = [];
  private waiters = new Set<() => void>();
  /** Set when the member leaves: its folder is gone, so late entries are dropped. */
  private deleted = false;

  constructor(
    private path: string,
    private state: MemberState,
  ) {
    for (const line of readLines(path)) {
      try {
        this.entries.push(JSON.parse(line));
      } catch {
        // A torn last line after a crash; skip it.
      }
    }
  }

  /** When the first entry was written, if any. */
  get firstAt(): string | undefined {
    return this.entries[0]?.at;
  }

  private get lastSeq(): number {
    return this.entries.at(-1)?.seq ?? 0;
  }

  add(entry: NewEntry): void {
    if (this.deleted) return;
    const { kind, ...rest } = entry;
    const full = { seq: this.lastSeq + 1, kind, at: nowRfc3339(), ...rest } as LogEntry;
    appendLine(this.path, JSON.stringify(full));
    this.entries.push(full);
    if (inInbox(full)) for (const w of this.waiters) w();
  }

  /**
   * The messages this member sent at or after `since` that `identity` did not receive whole:
   * the relay never passed it the message, or it did not confirm every file. Oldest first.
   */
  missedBy(identity: string, since: number): SentEntry[] {
    const sent = new Map<string, SentEntry>();
    const reached = new Map<string, boolean>();
    for (const e of this.entries) {
      if (e.kind === "sent") {
        if (Date.parse(e.sent_at) < since) continue;
        sent.set(e.id, e);
        reached.set(e.id, gotAll(identity, e.delivered_to, e.files));
      } else if (e.kind === "resent" && sent.has(e.id) && !reached.get(e.id)) {
        reached.set(e.id, gotAll(identity, e.delivered_to, e.files));
      }
    }
    return [...sent.values()].filter((e) => !reached.get(e.id));
  }

  /** Inbox items after `after`, at most `limit`. */
  private inboxAfter(after: number, limit: number): InboxItem[] {
    let lo = 0;
    let hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.entries[mid]!.seq <= after) lo = mid + 1;
      else hi = mid;
    }
    const out: InboxItem[] = [];
    for (let i = lo; i < this.entries.length && out.length < limit; i++) {
      const e = this.entries[i]!;
      if (inInbox(e)) out.push(e);
    }
    return out;
  }

  /**
   * Reads the inbox per the Local API: without `after`, unread items, marking them read.
   * Waits up to `waitMs` (Infinity for forever) when nothing is new.
   */
  async read(opts: { after?: number; limit: number; waitMs: number; signal?: AbortSignal }): Promise<InboxItem[]> {
    const from = () => opts.after ?? this.state.cursor;
    let items = this.inboxAfter(from(), opts.limit);
    if (items.length === 0 && opts.waitMs > 0) {
      await this.waitForNew(opts.waitMs, opts.signal);
      items = this.inboxAfter(from(), opts.limit);
    }
    if (opts.after === undefined && items.length > 0) this.state.cursor = items.at(-1)!.seq;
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

  /** Ends waiting reads. */
  close(): void {
    for (const w of [...this.waiters]) w();
  }

  /** Before the member's folder is deleted: ends reads and drops later entries, such as a send that ends after. */
  delete(): void {
    this.close();
    this.deleted = true;
  }
}
