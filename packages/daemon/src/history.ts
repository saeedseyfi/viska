// A thread's history for the people who run its agents: the logs of every member on this machine,
// merged into one order. It reads the files directly, so it works whether or not the daemon runs.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { fromB64url, keypairFromSeed, suffixOf } from "@viska/protocol";
import type { LogEntry } from "./log";
import { readJson } from "./state/files";
import { Layout } from "./state/layout";

/** A log entry and the handle on this machine whose log it came from. */
export type HistoryEntry = LogEntry & { member: string };

const POLL_MS = 250;

/** One member's log file, read from where the last read stopped. It follows the file when it moves on leaving. */
class LogTail {
  private offset = 0;
  private partial = "";

  constructor(
    readonly member: string,
    public path: string,
  ) {}

  /** The whole lines written since the last read. A torn line waits for the rest of it. */
  read(): HistoryEntry[] {
    if (!existsSync(this.path)) return [];
    const size = statSync(this.path).size;
    if (size === this.offset) return [];
    const buf = Buffer.alloc(size - this.offset);
    const fd = openSync(this.path, "r");
    try {
      readSync(fd, buf, 0, buf.length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset = size;
    const lines = (this.partial + buf.toString("utf8")).split("\n");
    this.partial = lines.pop()!;
    const out: HistoryEntry[] = [];
    for (const line of lines) {
      if (!line) continue;
      try {
        out.push({ ...(JSON.parse(line) as LogEntry), member: this.member });
      } catch {
        // A line torn by a crash; the daemon skips it too.
      }
    }
    return out;
  }
}

export class ThreadHistory {
  private layout: Layout;
  private tails = new Map<string, LogTail>();

  constructor(
    home: string,
    readonly thread: string,
  ) {
    this.layout = new Layout(home);
  }

  /** Whether this machine has the thread, or still has logs of it. */
  exists(): boolean {
    return existsSync(this.layout.threadFile(this.thread)) || this.logs().length > 0;
  }

  /** The handles on this machine with a log in the thread, now or from before they left. */
  members(): string[] {
    return [...new Set(this.logs().map(([h]) => h))];
  }

  /** `[handle, path]` of every log of the thread: kept logs of members that left, then current members. */
  private logs(): [string, string][] {
    const current = this.layout
      .handles(this.thread)
      .map((h): [string, string] => [h, this.layout.member(this.thread, h).log])
      .filter(([, p]) => existsSync(p));
    return [...this.layout.leftLogs(this.thread), ...current];
  }

  /** The suffix of this machine's identities, so `planner#<suffix>` is the local planner. Null before the first start. */
  localSuffix(): string | null {
    try {
      const k = readJson<{ seed: string }>(this.layout.key);
      return k ? suffixOf(keypairFromSeed(fromB64url(k.seed)).publicKey) : null;
    } catch {
      return null;
    }
  }

  /** Entries written since the last call, from every member's log, in the order they were written. */
  next(only?: string): HistoryEntry[] {
    for (const [h, path] of this.logs()) {
      if (only !== undefined && h !== only) continue;
      // By file, not path: a log moved to history on leaving is the same file, read on from where it was.
      let key: string;
      try {
        const s = statSync(path);
        key = `${s.dev}:${s.ino}`;
      } catch {
        continue;
      }
      const tail = this.tails.get(key);
      if (tail) tail.path = path;
      else this.tails.set(key, new LogTail(h, path));
    }
    const out = [...this.tails.values()].flatMap((t) => t.read());
    // `at` has a resolution of one second; the sort is stable, so each log keeps its own order within it.
    return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  }

  /** Yields batches of new entries until `signal` aborts, starting with everything already written. */
  async *follow(opts: { member?: string; signal?: AbortSignal; pollMs?: number } = {}): AsyncGenerator<HistoryEntry[]> {
    while (!opts.signal?.aborted) {
      const batch = this.next(opts.member);
      if (batch.length > 0) yield batch;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, opts.pollMs ?? POLL_MS);
        function done() {
          clearTimeout(timer);
          opts.signal?.removeEventListener("abort", done);
          resolve();
        }
        opts.signal?.addEventListener("abort", done);
      });
    }
  }
}

/** How an RFC 3339 time reads to the person: a date and a time of day. */
export type Clock = (at: string) => { date: string; time: string };

const pad = (n: number) => String(n).padStart(2, "0");

/** The person's local time zone. */
export const localClock: Clock = (at) => {
  const d = new Date(at);
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
  };
};

export const utcClock: Clock = (at) => ({ date: at.slice(0, 10), time: at.slice(11, 19) });

/** Two machine-local logs report the same join or leave within this window. */
const SAME_EVENT_MS = 5_000;
const INDENT = " ".repeat(10);

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let n = bytes / 1024;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) (n /= 1024), u++;
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[u]}`;
}

/**
 * Turns history entries into a transcript of the thread, as a person reads a group chat.
 * A message two members on this machine both logged, as sent and as received, shows once,
 * and so does a join or leave they both saw.
 */
export class Transcript {
  private shown = new Set<string>();
  private events = new Map<string, number>();
  private suffixes = new Map<string, Set<string>>();
  private day: string | null = null;

  constructor(
    private localSuffix: string | null,
    private clock: Clock = localClock,
  ) {}

  /** The lines for a batch of entries, in order. */
  lines(batch: HistoryEntry[]): string[] {
    for (const e of batch) for (const id of this.identities(e)) this.see(id);
    return batch.flatMap((e) => this.entry(e));
  }

  private identities(e: HistoryEntry): string[] {
    const local = this.localSuffix ? [`${e.member}#${this.localSuffix}`] : [];
    switch (e.kind) {
      case "sent":
        return [...local, ...e.delivered_to];
      case "message":
      case "transfer_failed":
        return [...local, e.from];
      case "joined":
      case "left":
        return [...local, e.identity];
    }
  }

  private see(identity: string): void {
    const [handle, suffix = ""] = identity.split("#");
    const s = this.suffixes.get(handle!) ?? new Set();
    s.add(suffix);
    this.suffixes.set(handle!, s);
  }

  /** The handle alone, unless two identities in the thread share it. */
  private name(identity: string): string {
    const handle = identity.split("#")[0]!;
    return (this.suffixes.get(handle)?.size ?? 0) > 1 ? identity : handle;
  }

  private localName(handle: string): string {
    return this.localSuffix ? this.name(`${handle}#${this.localSuffix}`) : handle;
  }

  /** Whether to show `key` now; marks it shown. */
  private first(key: string, at: string): boolean {
    if (key.startsWith("event:")) {
      const t = Date.parse(at);
      const last = this.events.get(key);
      this.events.set(key, t);
      return last === undefined || Math.abs(t - last) > SAME_EVENT_MS;
    }
    if (this.shown.has(key)) return false;
    this.shown.add(key);
    return true;
  }

  private stamp(at: string): string[] {
    const { date, time } = this.clock(at);
    const out = date === this.day ? [] : [date];
    this.day = date;
    out.push(time);
    return out;
  }

  /** `time  who  first line`, with further lines indented under the time. */
  private block(at: string, who: string, text: string, more: string[] = []): string[] {
    const head = this.stamp(at);
    const time = head.pop()!;
    const [first = "", ...rest] = text.split("\n");
    return [
      ...head,
      `${time}  ${who}${first ? `  ${first}` : ""}`,
      ...rest.map((l) => INDENT + l),
      ...more.map((l) => INDENT + l),
    ];
  }

  private entry(e: HistoryEntry): string[] {
    switch (e.kind) {
      case "sent": {
        if (!this.first(`msg:${e.id}`, e.at)) return [];
        const more = (e.files ?? []).map((f) => {
          const missing = e.delivered_to.filter((id) => !f.received_by.includes(id));
          const note = missing.length ? `, not received by ${missing.map((id) => this.name(id)).join(", ")}` : "";
          return `file ${f.name ?? "(unnamed)"}, ${size(f.size)}, from ${f.path}${note}`;
        });
        if (e.delivered_to.length === 0) more.push("(reached no one)");
        return this.block(e.at, this.localName(e.member), e.text, more);
      }
      case "message": {
        if (!this.first(`msg:${e.id}`, e.at)) return [];
        const more = (e.files ?? []).map((f) => `file ${f.name ?? "(unnamed)"}, ${size(f.size)}, at ${f.path}`);
        return this.block(e.at, this.name(e.from), e.text, more);
      }
      case "transfer_failed":
        if (!this.first(`failed:${e.id}:${e.member}`, e.at)) return [];
        return this.block(e.at, this.name(e.from), "", [`files did not reach ${this.localName(e.member)}: ${e.reason}`]);
      case "joined":
      case "left":
        if (!this.first(`event:${e.kind}:${e.identity}`, e.at)) return [];
        return this.block(e.at, this.name(e.identity), `(${e.kind})`);
    }
  }
}
