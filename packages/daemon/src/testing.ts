// Test utilities for code that drives a daemon through its Local API.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromB64url, keypairFromSeed, parseThreadFile, type Keypair, type ThreadFile } from "@viska/protocol";
import { LocalApiClient } from "./api/client";
import { startDaemon, type RunningDaemon } from "./run";
import { readJson } from "./state/files";
import { Layout } from "./state/layout";

export { Layout };

/** The keypair of a daemon, to forge messages that come from its own members. */
export function readDaemonKey(home: string): Keypair {
  const k = readJson<{ seed: string }>(new Layout(home).key);
  if (!k) throw new Error(`no daemon key in ${home}`);
  return keypairFromSeed(fromB64url(k.seed));
}

/** A daemon's file of a thread. */
export function readThreadFile(home: string, name: string): ThreadFile {
  const t = parseThreadFile(readJson(new Layout(home).threadFile(name)));
  if (!t) throw new Error(`no readable thread file ${name}`);
  return t;
}

export const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

export interface TestDaemon {
  home: string;
  running: RunningDaemon;
  api: LocalApiClient;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export function testDaemon(home = tmp("viska-d-"), extra: Partial<Parameters<typeof startDaemon>[0]> = {}): TestDaemon {
  const opts = { home, log: () => {}, ...extra };
  const d: TestDaemon = {
    home,
    running: startDaemon(opts),
    api: undefined as unknown as LocalApiClient,
    async restart() {
      await d.running.stop();
      d.running = startDaemon(opts);
      d.api = new LocalApiClient(d.running.socket);
    },
    async stop() {
      await d.running.stop();
    },
  };
  d.api = new LocalApiClient(d.running.socket);
  return d;
}

/** The Local API path of a member, or of one of its endpoints. */
export const memberPath = (thread: string, handle: string, leaf = "") => `/v1/threads/${thread}/members/${handle}${leaf ? "/" + leaf : ""}`;

/** Drops a member's relay connection; it reconnects at once. */
export const dropConnection = (d: TestDaemon, thread: string, handle: string) => d.running.daemon.getMember(thread, handle).reconnect();

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(25);
  }
}

export const cleanup = (...dirs: string[]) => dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
