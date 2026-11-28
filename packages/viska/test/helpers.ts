import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon, type RunningDaemon } from "../src/daemon/run";
import { startRelayServer } from "../src/relay/server";

export const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

export class Api {
  constructor(public socket: string) {}

  async call(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const res = await fetch(`http://viska${path}`, {
      method,
      unix: this.socket,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    } as RequestInit);
    const text = await res.text();
    let parsed: any = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, body: parsed };
  }

  get = (p: string) => this.call("GET", p);
  post = (p: string, b: unknown) => this.call("POST", p, b);
  del = (p: string) => this.call("DELETE", p);
}

export interface TestDaemon {
  home: string;
  running: RunningDaemon;
  api: Api;
  restart(): Promise<void>;
  stop(): Promise<void>;
}

export function testDaemon(home = tmp("viska-d-"), extra: Partial<Parameters<typeof startDaemon>[0]> = {}): TestDaemon & { logs: string[] } {
  const logs: string[] = [];
  const opts = { home, log: (m: string) => logs.push(m), ...extra };
  const d: TestDaemon & { logs: string[] } = {
    home,
    logs,
    running: startDaemon(opts),
    api: undefined as unknown as Api,
    async restart() {
      await d.running.stop();
      d.running = startDaemon(opts);
      d.api = new Api(d.running.socket);
    },
    async stop() {
      await d.running.stop();
    },
  };
  d.api = new Api(d.running.socket);
  return d;
}

export function testRelay(port = 0) {
  const dir = tmp("viska-r-");
  const r = startRelayServer({ hostname: "127.0.0.1", port, dataDir: dir });
  return { ...r, dir };
}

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
