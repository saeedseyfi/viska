// The daemon: one per OS user. Holds the threads and members on this machine and runs the operations
// behind the Local API. It reaches every relay the same way, by its address, whatever serves it.
import {
  b64url,
  identityOf,
  inviteLink,
  isName,
  isReachableRelay,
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
import { dialWebSocket, memoryPipePair, type Pipe } from "@viska/transport";
import { DaemonError } from "./errors";
import { InviteClient } from "./invites";
import { Member, type MemberContext } from "./member";
import type { Dialer } from "./session";
import { appendLine, readJson, remove, writeJson } from "./state/files";
import { KnownKeys, loadOrCreateKeypair } from "./state/keys";
import { Layout } from "./state/layout";

export interface DaemonOptions {
  home: string;
  /**
   * Relays by name: a thread file or a request that names one, such as `local`, reaches the address given here.
   * Whoever runs the daemon says where these relays are; the daemon does not run them.
   */
  relays?: Record<string, string>;
  /** Opens a pipe to a thread on a relay address. A WebSocket unless a test or a new transport replaces it. */
  dial?: Dialer;
  log?: (msg: string) => void;
  /** Stall time of file transfers; the protocol's 60 s unless a test shortens it. */
  transferStallMs?: number;
}

const dialWebSocketRelay: Dialer = (relay, id) => dialWebSocket(threadSocketUrl(relay, id));

/** A pipe that is closed at once: what a member gets for a relay it has no address for. It retries with backoff. */
function closedPipe(): Pipe {
  const [client, other] = memoryPipePair();
  other.close();
  return client;
}

/** A thread and the member that just joined it. */
export interface Joined {
  thread: ThreadFile;
  member: Member;
}

export class Daemon {
  readonly layout: Layout;
  readonly keypair: Keypair;
  readonly log: (msg: string) => void;
  private relays: Record<string, string>;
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
    this.relays = { ...opts.relays };
    for (const [name, address] of Object.entries(this.relays))
      if (!isReachableRelay(address)) throw new Error(`relay ${name}: ${address} is not a relay address`);
    const dial = opts.dial ?? dialWebSocketRelay;
    this.ctx = {
      keypair: this.keypair,
      keys: this.keys,
      dial: (relay, id) => {
        const address = this.address(relay);
        if (isReachableRelay(address)) return dial(address, id);
        this.log(`no address for relay ${relay}`);
        return closedPipe();
      },
      log: this.log,
      transferStallMs: opts.transferStallMs,
    };
  }

  /** The address of a relay a thread file names: a named relay's configured address, or the address itself. */
  private address(relay: string): string {
    return this.relays[relay] ?? relay;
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
    if (!relay || !isReachableRelay(this.address(relay)))
      throw new DaemonError("bad_request", `relay: use ${Object.keys(this.relays).map((n) => `${n}, `).join("")}or the https address of a relay`);
    const existing = this.threads.get(name);
    if (existing) {
      // Agents on this machine join a thread by its name, when they name the same relay.
      if (existing.relay === relay) return { thread: existing, member: this.join(name, handle) };
      throw new DaemonError("thread_exists", `a thread named ${name} exists on another relay; pass another name`);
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
    // The invite names the relay's address, which joiners reach; the relay refuses if it serves no invites.
    const relay = this.address(t.relay);
    const secret = randomBytes(32);
    const data = sealInvite(secret, {
      v: VERSION,
      thread: { v: VERSION, name: t.name, relay, thread_id: t.thread_id, key: t.key },
      inviter: { identity: this.identity(handle), key: b64url(this.keypair.publicKey) },
    });
    const r = await this.invites.create(relay, data, uses, expiresIn);
    return { link: inviteLink(relay, r.id, secret), expiresAt: r.expires_at };
  }

  leave(thread: string, handle: string): void {
    this.getMember(thread, handle).leave();
    this.members.get(thread)!.delete(handle);
  }

  removeThread(thread: string): void {
    this.getThread(thread);
    for (const m of this.members.get(thread)?.values() ?? []) m.leave();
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
