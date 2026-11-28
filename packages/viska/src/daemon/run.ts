// Runs a daemon on its Unix socket, with the lock that keeps one daemon per OS user.
import { closeSync, existsSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { createHandler } from "./api";
import { Daemon, type DaemonOptions } from "./daemon";
import { Store } from "./store";
import { Transfers } from "./transfers";

export interface RunningDaemon {
  daemon: Daemon;
  socket: string;
  stop(): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Takes the lock, or returns the pid of the daemon that holds it. */
export function acquireLock(path: string): { ok: true } | { ok: false; pid: number } {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeSync(fd, String(process.pid));
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = Number(readFileSync(path, "utf8").trim());
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && alive(pid)) return { ok: false, pid };
      rmSync(path, { force: true }); // Stale lock of a daemon that died.
    }
  }
  throw new Error(`cannot take the lock ${path}`);
}

export function readLockPid(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 && alive(pid) ? pid : null;
}

export function startDaemon(opts: DaemonOptions & { lock?: boolean; transferStallMs?: number }): RunningDaemon {
  const store = new Store(opts.home);
  store.init();
  const lockPath = store.path("daemon.lock");
  if (opts.lock !== false) {
    const l = acquireLock(lockPath);
    if (!l.ok) throw new Error(`a daemon is already running with pid ${l.pid}`);
  }
  const socket = store.path("viska.sock");
  rmSync(socket, { force: true });

  const daemon = new Daemon(opts);
  const transfers = new Transfers(opts.transferStallMs);
  daemon.setTransferHooks(transfers);
  daemon.start();
  const server = Bun.serve({
    unix: socket,
    // Inbox reads can wait forever. Bun's types omit this option for Unix sockets.
    ...({ idleTimeout: 0 } as {}),
    maxRequestBodySize: 1 << 20,
    fetch: createHandler(daemon, transfers),
  });
  let stopped = false;
  return {
    daemon,
    socket,
    async stop() {
      if (stopped) return;
      stopped = true;
      daemon.stop();
      transfers.stop();
      await server.stop(true);
      rmSync(socket, { force: true });
      if (opts.lock !== false) rmSync(lockPath, { force: true });
      daemon.log("stopped");
    },
  };
}
