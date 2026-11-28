// The daemon: one per OS user. Holds every member, the keypair and local state.
import { appendFileSync } from "node:fs";
import { b64url, fromB64url } from "../wire/encoding";
import { generateKeypair, keypairFromSeed, randomBytes, type Keypair } from "../wire/crypto";
import { identityOf, isName } from "../wire/identity";
import { VERSION } from "../wire/message";
import {
  inviteLink,
  newThreadFile,
  normalizeRelay,
  openInvite,
  parseInviteLink,
  parseThreadFile,
  sealInvite,
  type ThreadFile,
} from "../wire/thread";
import { LocalRelay } from "../relay/local";
import { ApiError } from "./errors";
import { Member, type MemberContext, type TransferHooks } from "./member";
import { Store } from "./store";
import { dialWebSocket, type Transport } from "./transport";

export interface DaemonOptions {
  home: string;
  /** Overrides how the daemon opens pipes to server relays, for tests. */
  dialRemote?: (relay: string, threadId: string) => Transport;
  /** Overrides fetch for relay HTTP calls, for tests. */
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

const RELAY_HTTP_TIMEOUT_MS = 15_000;

export class Daemon {
  readonly store: Store;
  readonly keypair: Keypair;
  readonly localRelay = new LocalRelay();
  readonly threads = new Map<string, ThreadFile>();
  /** thread name -> handle -> member */
  readonly members = new Map<string, Map<string, Member>>();
  private known: Record<string, string>;
  private ctx: MemberContext;
  private fetchFn: typeof fetch;
  readonly log: (msg: string) => void;

  constructor(private opts: DaemonOptions) {
    this.store = new Store(opts.home);
    this.store.init();
    this.log = opts.log ?? ((m) => appendFileSync(this.store.path("daemon.log"), `${new Date().toISOString()} ${m}\n`, { mode: 0o600 }));
    this.fetchFn = opts.fetch ?? fetch;
    this.keypair = this.loadKey();
    this.known = this.store.readJson<Record<string, string>>("known.json") ?? {};
    const dialRemote = opts.dialRemote ?? dialWebSocket;
    this.ctx = {
      store: this.store,
      keypair: this.keypair,
      dial: (relay, id) => (relay === "local" ? this.localRelay.dial(id) : dialRemote(relay, id)),
      knownKey: (id) => this.known[id],
      recordKey: (id, key) => this.recordKey(id, key),
      log: this.log,
    };
  }

  setTransferHooks(hooks: TransferHooks): void {
    this.ctx.transfers = hooks;
  }

  private loadKey(): Keypair {
    const k = this.store.readJson<{ v: number; seed: string }>("key.json");
    if (k) return keypairFromSeed(fromB64url(k.seed));
    const kp = generateKeypair();
    this.store.writeJson({ v: VERSION, seed: b64url(kp.secretKey), public_key: b64url(kp.publicKey) }, "key.json");
    return kp;
  }

  private recordKey(identity: string, key: string) {
    if (this.known[identity] !== undefined) return;
    this.known[identity] = key;
    this.store.writeJson(this.known, "known.json");
  }

  identity(handle: string): string {
    return identityOf(handle, this.keypair.publicKey);
  }

  /** Resumes every member on disk. */
  start(): void {
    for (const f of this.store.list("threads")) {
      if (!f.endsWith(".thread")) continue;
      const t = parseThreadFile(this.store.readJson("threads", f));
      if (!t) {
        this.log(`skipping unreadable thread file ${f}`);
        continue;
      }
      this.threads.set(t.name, t);
      for (const handle of this.store.list("members", t.name)) {
        if (isName(handle)) this.addMember(t, handle).start();
      }
    }
    this.log(`started with ${this.memberCount()} members`);
  }

  stop(): void {
    for (const m of this.allMembers()) m.stop();
  }

  memberCount(): number {
    let n = 0;
    for (const ms of this.members.values()) n += ms.size;
    return n;
  }

  allMembers(): Member[] {
    return [...this.members.values()].flatMap((m) => [...m.values()]);
  }

  private addMember(t: ThreadFile, handle: string): Member {
    const m = new Member(this.ctx, t, handle, this.identity(handle));
    let ms = this.members.get(t.name);
    if (!ms) this.members.set(t.name, (ms = new Map()));
    ms.set(handle, m);
    return m;
  }

  private saveThread(t: ThreadFile) {
    this.store.writeJson(t, "threads", `${t.name}.thread`);
    this.threads.set(t.name, t);
  }

  // ---- Operations behind the Local API ----

  getThread(name: string): ThreadFile {
    const t = this.threads.get(name);
    if (!t) throw new ApiError("not_found", `no thread named ${name}`);
    return t;
  }

  getMember(thread: string, handle: string): Member {
    this.getThread(thread);
    const m = this.members.get(thread)?.get(handle);
    if (!m) throw new ApiError("not_found", `${handle} is not a member of ${thread}`);
    return m;
  }

  listThreads() {
    return [...this.threads.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((t) => ({
        name: t.name,
        relay: t.relay,
        members: [...(this.members.get(t.name)?.values() ?? [])].map((m) => ({
          handle: m.handle,
          identity: m.identity,
          connected: m.connected,
        })),
      }));
  }

  createThread(name: string, relayIn: string, handle: string) {
    const relay = normalizeRelay(relayIn);
    if (!relay) throw new ApiError("bad_request", "relay: use local, or the https address of a relay");
    const existing = this.threads.get(name);
    if (existing) {
      // Agents on this machine join a local thread by its name.
      if (existing.relay === "local" && relay === "local") return this.joinMember(name, handle, true);
      throw new ApiError("thread_exists", `a thread named ${name} exists; pass another name`);
    }
    const t = newThreadFile(name, relay);
    this.saveThread(t);
    return this.joinMember(name, handle, true);
  }

  joinMember(thread: string, handle: string, full = false) {
    const t = this.getThread(thread);
    if (this.members.get(thread)?.has(handle)) throw new ApiError("member_exists", `${handle} is already a member of ${thread}`);
    const m = this.addMember(t, handle);
    m.persist();
    m.start();
    const ref = { handle, identity: m.identity };
    return full ? { name: t.name, relay: t.relay, member: ref } : ref;
  }

  async joinFromInvite(link: string, handle: string, nameIn?: string) {
    const p = parseInviteLink(link);
    if (!p) throw new ApiError("bad_request", "invite: not an invite link");
    const res = await this.relayFetch(`${p.relay}/v1/invites/${p.id}`, { method: "POST" });
    if (res.status === 404) throw new ApiError("invite_not_found", "the relay does not have the invite; it is unknown, used up or expired");
    if (!res.ok) throw new ApiError("relay_unreachable", `the relay answered ${res.status}`);
    let data: Uint8Array;
    try {
      data = fromB64url(((await res.json()) as { data: string }).data);
    } catch {
      throw new ApiError("relay_unreachable", "the relay sent an unreadable answer");
    }
    const inv = openInvite(p.secret, data);
    if (!inv) throw new ApiError("bad_request", "invite: the invite does not open with this link");
    // The relay in the link must match the thread's relay, so a relay cannot redirect joiners.
    if (inv.thread.relay !== p.relay) throw new ApiError("bad_request", "invite: the thread lives on another relay");

    const name = nameIn ?? inv.thread.name;
    const existing = this.threads.get(name);
    if (existing && existing.thread_id !== inv.thread.thread_id)
      throw new ApiError("thread_exists", `a different thread named ${name} exists; pass another name`);
    // The inviter is the trust anchor: record its key before connecting.
    const recorded = this.known[inv.inviter.identity];
    if (recorded !== undefined && recorded !== inv.inviter.key)
      throw new ApiError("bad_request", `invite: ${inv.inviter.identity} has another recorded key`);
    this.recordKey(inv.inviter.identity, inv.inviter.key);
    if (!existing) this.saveThread({ ...inv.thread, name });
    return this.joinMember(name, handle, true);
  }

  async createInvite(thread: string, handle: string, uses: number, expiresIn: number) {
    const t = this.getThread(thread);
    this.getMember(thread, handle);
    if (t.relay === "local") throw new ApiError("local_thread", "invites are for threads on a server or Cloudflare relay");
    const secret = randomBytes(32);
    const data = sealInvite(secret, {
      v: VERSION,
      thread: { v: VERSION, name: t.name, relay: t.relay, thread_id: t.thread_id, key: t.key },
      inviter: { identity: this.identity(handle), key: b64url(this.keypair.publicKey) },
    });
    const res = await this.relayFetch(`${t.relay}/v1/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ data: b64url(data), uses, expires_in: expiresIn }),
    });
    if (res.status !== 201) throw new ApiError("relay_unreachable", `the relay answered ${res.status}`);
    const body = (await res.json()) as { id: string; expires_at: string };
    return { link: inviteLink(t.relay, body.id, secret), expires_at: body.expires_at };
  }

  leave(thread: string, handle: string): void {
    const m = this.getMember(thread, handle);
    m.leave();
    this.members.get(thread)!.delete(handle);
  }

  removeThread(thread: string): void {
    this.getThread(thread);
    for (const m of this.members.get(thread)?.values() ?? []) m.leave();
    this.members.delete(thread);
    this.store.remove("members", thread);
    this.store.remove("threads", `${thread}.thread`);
    this.threads.delete(thread);
  }

  private async relayFetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchFn(url, { ...init, signal: AbortSignal.timeout(RELAY_HTTP_TIMEOUT_MS) });
    } catch (e) {
      throw new ApiError("relay_unreachable", `cannot reach the relay: ${(e as Error).message}`);
    }
  }
}
