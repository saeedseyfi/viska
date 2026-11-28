// A member's state.json: the inbox read cursor and the ids of messages already accepted (6.4).
import { MAX_PAST_MS, MAX_REMEMBERED_IDS } from "@viska/protocol";
import { readJson, writeJson } from "./files";

interface Saved {
  cursor: number;
  /** Accepted text and files message ids, with the time they were accepted. */
  ids: [string, number][];
}

export class MemberState {
  private cursorValue: number;
  private seen: Map<string, number>;

  constructor(private path: string) {
    const s = readJson<Saved>(path) ?? { cursor: 0, ids: [] };
    this.cursorValue = s.cursor;
    this.seen = new Map(s.ids);
  }

  get cursor(): number {
    return this.cursorValue;
  }

  set cursor(seq: number) {
    if (seq === this.cursorValue) return;
    this.cursorValue = seq;
    this.save();
  }

  /** Records a message id; false when it was accepted before. Keeps ids within MAX_PAST_MS, at most MAX_REMEMBERED_IDS. */
  firstTime(id: string, now = Date.now()): boolean {
    if (this.seen.has(id)) return false;
    this.seen.set(id, now);
    for (const [k, t] of this.seen) {
      if (this.seen.size <= MAX_REMEMBERED_IDS && t >= now - MAX_PAST_MS) break;
      this.seen.delete(k);
    }
    this.save();
    return true;
  }

  private save(): void {
    writeJson(this.path, { cursor: this.cursorValue, ids: [...this.seen] } satisfies Saved);
  }
}
