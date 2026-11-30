// A member's state.json: the inbox read cursor, the ids of messages already accepted (6.4),
// and when the member joined, which bounds what it asks for when it catches up (6.6).
import { MAX_PAST_MS, MAX_REMEMBERED_IDS } from "@viska/protocol";
import { readJson, writeJson } from "./files";

interface Saved {
  cursor: number;
  /** Accepted text and files message ids, with the time they were accepted. */
  ids: [string, number][];
  /** When the member joined the thread, in RFC 3339. Absent in state written before catch-up existed. */
  joined_at?: string;
}

export class MemberState {
  private cursorValue: number;
  private seen: Map<string, number>;
  private joined: string | undefined;

  constructor(private path: string) {
    const s = readJson<Saved>(path) ?? { cursor: 0, ids: [] };
    this.cursorValue = s.cursor;
    this.seen = new Map(s.ids);
    this.joined = s.joined_at;
  }

  get joinedAt(): string | undefined {
    return this.joined;
  }

  set joinedAt(at: string | undefined) {
    if (at === this.joined) return;
    this.joined = at;
    this.save();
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

  /** Forgets an accepted id, so that a resend of a message whose files never arrived is accepted. */
  forget(id: string): void {
    if (this.seen.delete(id)) this.save();
  }

  private save(): void {
    const s: Saved = { cursor: this.cursorValue, ids: [...this.seen] };
    if (this.joined) s.joined_at = this.joined;
    writeJson(this.path, s);
  }
}
