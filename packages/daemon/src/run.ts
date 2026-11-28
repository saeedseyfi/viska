// Runs a daemon: takes the lock, resumes the members, and serves the Local API on the Unix socket.
import { rmSync } from "node:fs";
import { createHandler } from "./api/routes";
import { Daemon, type DaemonOptions } from "./daemon";
import { acquireLock } from "./state/lock";
import { Store } from "./state/store";

export interface RunningDaemon {
  daemon: Daemon;
  socket: string;
  stop(): Promise<void>;
}

export function startDaemon(opts: DaemonOptions & { lock?: boolean }): RunningDaemon {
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
  daemon.start();
  const server = Bun.serve({
    unix: socket,
    // Inbox reads can wait forever. Bun's types omit this option for Unix sockets.
    ...({ idleTimeout: 0 } as {}),
    maxRequestBodySize: 1 << 20,
    fetch: createHandler(daemon),
  });
  let stopped = false;
  return {
    daemon,
    socket,
    async stop() {
      if (stopped) return;
      stopped = true;
      daemon.stop();
      await server.stop(true);
      rmSync(socket, { force: true });
      if (opts.lock !== false) rmSync(lockPath, { force: true });
      daemon.log("stopped");
    },
  };
}
