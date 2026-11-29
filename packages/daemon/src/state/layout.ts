// Where each piece of the daemon's state lives under its home folder (docs/reference/local-state.md).
import { chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { HOME_DIR, HOME_ENV, SOCKET_FILE } from "@viska/protocol";
import { ensureDir, listDir } from "./files";

/** The daemon's home folder: $VISKA_HOME, else ~/.viska. */
export const resolveHome = (env = process.env) => env[HOME_ENV] || join(homedir(), HOME_DIR);

export class Layout {
  readonly key: string;
  readonly known: string;
  readonly socket: string;
  readonly lock: string;
  readonly log: string;
  readonly threads: string;
  readonly members: string;
  /** Logs of members that left, kept for the people who run the agents. */
  readonly history: string;

  constructor(readonly home: string) {
    this.key = join(home, "key.json");
    this.known = join(home, "known.json");
    this.socket = join(home, SOCKET_FILE);
    this.lock = join(home, "daemon.lock");
    this.log = join(home, "daemon.log");
    this.threads = join(home, "threads");
    this.members = join(home, "members");
    this.history = join(home, "history");
  }

  /** Creates the home folder, open to its OS user only. */
  init(): this {
    ensureDir(this.home);
    chmodSync(this.home, 0o700);
    ensureDir(this.threads);
    ensureDir(this.members);
    return this;
  }

  threadFile = (thread: string) => join(this.threads, `${thread}.thread`);
  threadNames = () => listDir(this.threads).flatMap((f) => (f.endsWith(".thread") ? [f.slice(0, -".thread".length)] : []));
  handles = (thread: string) => listDir(this.threadMembers(thread));
  threadMembers = (thread: string) => join(this.members, thread);
  /** Where a member's log goes when it leaves: one file per stay, named by when it left. */
  leftLog = (thread: string, handle: string, at = new Date()) =>
    join(this.history, thread, `${handle}.${at.toISOString().replace(/[-:]/g, "").replace(".", "")}.jsonl`);
  /** The kept logs of a thread: `[handle, path]` for each. */
  leftLogs = (thread: string): [string, string][] =>
    listDir(join(this.history, thread)).flatMap((f) => {
      const m = /^([a-z0-9-]{1,32})\.\d{8}T\d{9}Z\.jsonl$/.exec(f);
      return m ? [[m[1]!, join(this.history, thread, f)] as [string, string]] : [];
    });
  member = (thread: string, handle: string) => new MemberLayout(join(this.members, thread, handle));
}

export class MemberLayout {
  /** Sent and received, in one order; the inbox is the received part. */
  readonly log: string;
  readonly state: string;
  readonly files: string;

  constructor(readonly dir: string) {
    this.log = join(dir, "log.jsonl");
    this.state = join(dir, "state.json");
    this.files = join(dir, "files");
  }
}
