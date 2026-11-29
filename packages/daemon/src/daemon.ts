// The daemon: one per OS user. Holds the threads and members on this machine and runs the operations
// behind the Local API. The local relay runs inside it.
import {
  b64url,
  identityOf,
  inviteLink,
  isName,
  LOCAL_RELAY,
  newThreadFile,
  normalizeRelay,
  openInvite,
  parseInviteLink,
  parseThreadFile,
  randomBytes,
  sealInvite,
  threadSocketUrl,
  VERSION,
  type Keypair,
  type ThreadFile,
} from "@viska/protocol";
import { RelayHub } from "@viska/relay";
import { dialWebSocket, memoryPipePair, type Pipe } from "@viska/transport";
import { DaemonError } from "./errors";
import { InviteClient } from "./invites";
import { Member, type MemberContext } from "./member";
import type { Dialer } from "./session";
import { appendLine, readJson, remove, writeJson } from "./state/files";
import { KnownKeys, loadOrCreateKeypair } from "./state/keys";
import { Layout } from "./state/layout";

/** Dialers by the scheme of a relay address: `local`, `https`, `http`. */
export type Dialers = Record<string, Dialer>;

export interface DaemonOptions {
  home: string;
  /** Replaces or adds dialers by scheme; a new transport plugs in here. */
  dialers?: Dialers;
  log?: (msg: string) => void;
  /** Stall time of file transfers; the protocol's 60 s unless a test shortens it. */
  transferStallMs?: number;
}

const schemeOf = (relay: string) => (relay === LOCAL_RELAY ? LOCAL_RELAY : new URL(relay).protocol.slice(0, -1));

/** A thread and the member that just joined it. */
export interface Joined {
  thread: ThreadFile;
  member: Member;
}

export class Daemon {
  readonly layout: Layout;
  readonly keypair: Keypair;
  readonly log: (msg: string) => void;
  /** The local relay (F12): threads on it never leave this machine. */
  private localRelay = new RelayHub();
  private threads = new Map<string, ThreadFile>();
  /** thread name -> handle -> member */
  private members = new Map<string, Map<string, Member>>();
  private keys: KnownKeys;
  private invites: InviteClient;
  private ctx: MemberContext;

  constructor(opts: DaemonOptions) {
    this.layout = new Layout(opts.home).init();
    this.log = opts.log ?? ((m) => appendLine(this.layout.log, `${new Date().toISOString()} ${m}`));
    this.keypair = loadOrCreateKeypair(this.layout.key);
    this.keys = new KnownKeys(this.layout.known);
    this.invites = new InviteClient();
    const websocket: Dialer = (relay, id) => dialWebSocket(threadSocketUrl(relay, id));
    const dialers: Dialers = { [LOCAL_RELAY]: (_, id) => this.dialLocal(id), https: websocket, http: websocket, ...opts.dialers };
    this.ctx = {
      keypair: this.keypair,
      keys: this.keys,
      dial: (relay, id) => dialers[schemeOf(relay)]!(relay, id),
      log: this.log,
      transferStallMs: opts.transferStallMs,
    };
  }

  private dialLocal(threadId: string): Pipe {
    const [client, relay] = memoryPipePair();
    this.localRelay.accept(threadId, relay);
    return client;
  }

  identity(handle: string): string {
    return identityOf(handle, this.keypair.publicKey);
  }

  /** Resumes every member on disk. */
  start(): void {
    for (const name of this.layout.threadNames()) {
      let t: ThreadFile | null = null;
      try {
        t = parseThreadFile(readJson(this.layout.threadFile(name)));
      } catch {}
      if (!t) {
        this.log(`skipping unreadable thread file ${name}.thread`);
        continue;
      }
      this.threads.set(t.name, t);
      for (const handle of this.layout.handles(t.name)) if (isName(handle)) this.addMember(t, handle).start();
    }
    this.log(`started with ${this.memberCount()} members`);
  }

  stop(): void {
    for (const ms of this.members.values()) for (const m of ms.values()) m.stop();
  }

  memberCount(): number {
    let n = 0;
    for (const ms of this.members.values()) n += ms.size;
    return n;
  }

  getThread(name: string): ThreadFile {
    const t = this.threads.get(name);
    if (!t) throw new DaemonError("not_found", `no thread named ${name}`);
    return t;
  }

  getMember(thread: string, handle: string): Member {
    this.getThread(thread);
    const m = this.members.get(thread)?.get(handle);
    if (!m) throw new DaemonError("not_found", `${handle} is not a member of ${thread}`);
    return m;
  }

  /** Every thread by name, with its members on this machine. */
  listThreads(): { thread: ThreadFile; members: Member[] }[] {
    return [...this.threads.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((thread) => ({ thread, members: [...(this.members.get(thread.name)?.values() ?? [])] }));
  }

  createThread(name: string, relayIn: string, handle: string): Joined {
    const relay = normalizeRelay(relayIn);
    if (!relay) throw new DaemonError("bad_request", "relay: use local, or the https address of a relay");
    const existing = this.threads.get(name);
    if (existing) {
      // Agents on this machine join a local thread by its name.
      if (existing.relay === LOCAL_RELAY && relay === LOCAL_RELAY) return { thread: existing, member: this.join(name, handle) };
      throw new DaemonError("thread_exists", `a thread named ${name} exists; pass another name`);
    }
    const t = newThreadFile(name, relay);
    this.saveThread(t);
    return { thread: t, member: this.join(name, handle) };
  }

  join(thread: string, handle: string): Member {
    const t = this.getThread(thread);
    if (this.members.get(thread)?.has(handle)) throw new DaemonError("member_exists", `${handle} is already a member of ${thread}`);
    const m = this.addMember(t, handle);
    m.start();
    return m;
  }

  async joinFromInvite(link: string, handle: string, nameIn?: string): Promise<Joined> {
    const p = parseInviteLink(link);
    if (!p) throw new DaemonError("bad_request", "invite: not an invite link");
    const inv = openInvite(p.secret, await this.invites.redeem(p.relay, p.id));
    if (!inv) throw new DaemonError("bad_request", "invite: the invite does not open with this link");
    // The relay in the link must be the thread's relay, so a relay cannot redirect joiners.
    if (inv.thread.relay !== p.relay) throw new DaemonError("bad_request", "invite: the thread lives on another relay");

    const name = nameIn ?? inv.thread.name;
    const existing = this.threads.get(name);
    if (existing && existing.thread_id !== inv.thread.thread_id)
      throw new DaemonError("thread_exists", `a different thread named ${name} exists; pass another name`);
    // The inviter is the trust anchor: record its key before connecting.
    if (!this.keys.accepts(inv.inviter.identity, inv.inviter.key))
      throw new DaemonError("bad_request", `invite: ${inv.inviter.identity} has another recorded key`);
    this.keys.record(inv.inviter.identity, inv.inviter.key);
    const t = existing ?? { ...inv.thread, name };
    if (!existing) this.saveThread(t);
    return { thread: t, member: this.join(name, handle) };
  }

  async createInvite(thread: string, handle: string, uses: number, expiresIn: number): Promise<{ link: string; expiresAt: string }> {
    const t = this.getThread(thread);
    this.getMember(thread, handle);
    if (t.relay === LOCAL_RELAY) throw new DaemonError("local_thread", "invites are for threads on a server or Cloudflare relay");
    const secret = randomBytes(32);
    const data = sealInvite(secret, {
      v: VERSION,
      thread: { v: VERSION, name: t.name, relay: t.relay, thread_id: t.thread_id, key: t.key },
      inviter: { identity: this.identity(handle), key: b64url(this.keypair.publicKey) },
    });
    const r = await this.invites.create(t.relay, data, uses, expiresIn);
    return { link: inviteLink(t.relay, r.id, secret), expiresAt: r.expires_at };
  }

  leave(thread: string, handle: string): void {
    this.getMember(thread, handle).leave(this.layout.leftLog(thread, handle));
    this.members.get(thread)!.delete(handle);
  }

  removeThread(thread: string): void {
    this.getThread(thread);
    for (const [handle, m] of this.members.get(thread) ?? []) m.leave(this.layout.leftLog(thread, handle));
    this.members.delete(thread);
    remove(this.layout.threadMembers(thread));
    remove(this.layout.threadFile(thread));
    this.threads.delete(thread);
  }

  private addMember(t: ThreadFile, handle: string): Member {
    const m = new Member(this.ctx, t, handle, this.identity(handle), this.layout.member(t.name, handle));
    let ms = this.members.get(t.name);
    if (!ms) this.members.set(t.name, (ms = new Map()));
    ms.set(handle, m);
    return m;
  }

  private saveThread(t: ThreadFile) {
    writeJson(this.layout.threadFile(t.name), t);
    this.threads.set(t.name, t);
  }
}
