// The daemon as an OS process: starting it in the background, stopping it, asking for its status,
// and running it in the foreground until a signal.
import { closeSync, openSync } from "node:fs";
import { LocalApiClient } from "./api/client";
import { startDaemon, type StartOptions } from "./run";
import { readPid } from "./state/lock";
import { HOME_ENV } from "@viska/protocol";
import { Layout } from "./state/layout";

const WAIT_MS = 10_000;
const POLL_MS = 50;

export type Status = { running: false } | { running: true; pid: number; members: number };

export class DaemonProcess {
  readonly layout: Layout;
  readonly api: LocalApiClient;

  /** `command` runs this program's `daemon` entry, such as `["viska", "daemon"]`. */
  constructor(
    home: string,
    private command: string[],
  ) {
    this.layout = new Layout(home);
    this.api = new LocalApiClient(this.layout.socket);
  }

  /** Starts the daemon in the background unless it runs; returns once the Local API answers. */
  async start(): Promise<boolean> {
    if (readPid(this.layout.lock) && (await this.api.answers())) return true;
    this.layout.init();
    const log = openSync(this.layout.log, "a", 0o600);
    const child = Bun.spawn(this.command, {
      stdin: "ignore",
      stdout: log,
      stderr: log,
      env: { ...process.env, [HOME_ENV]: this.layout.home },
      detached: true,
    } as Parameters<typeof Bun.spawn>[1]);
    closeSync(log);
    child.unref();
    return this.waitFor(
      () => this.api.answers(),
      () => child.exitCode !== null && !readPid(this.layout.lock),
    );
  }

  async stop(): Promise<{ wasRunning: boolean; stopped: boolean }> {
    const pid = readPid(this.layout.lock);
    if (!pid) return { wasRunning: false, stopped: true };
    process.kill(pid, "SIGTERM");
    return { wasRunning: true, stopped: await this.waitFor(() => !readPid(this.layout.lock)) };
  }

  async status(): Promise<Status> {
    const pid = readPid(this.layout.lock);
    if (!pid || !(await this.api.answers())) return { running: false };
    const { body } = await this.api.get("/v1/threads");
    const members = (body.threads as { members: unknown[] }[]).reduce((n, t) => n + t.members.length, 0);
    return { running: true, pid, members };
  }

  private async waitFor(ok: () => Promise<boolean> | boolean, failed = () => false): Promise<boolean> {
    for (const end = Date.now() + WAIT_MS; Date.now() < end; await Bun.sleep(POLL_MS)) {
      if (await ok()) return true;
      if (failed()) return false;
    }
    return false;
  }
}

/** Runs the daemon in this process until SIGTERM or SIGINT. */
export function runDaemon(home: string, version: string, opts: Omit<StartOptions, "home"> = {}): Promise<never> {
  process.umask(0o077);
  const running = startDaemon({ ...opts, home });
  running.daemon.log(`daemon ${version} pid ${process.pid} listening on ${running.socket}`);
  const shutdown = async () => {
    await running.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", () => {}); // Outlives the terminal that started it.
  process.on("uncaughtException", (e) => running.daemon.log(`uncaught: ${e.stack ?? e}`));
  process.on("unhandledRejection", (e) => running.daemon.log(`unhandled rejection: ${(e as Error)?.stack ?? e}`));
  return new Promise(() => {});
}
