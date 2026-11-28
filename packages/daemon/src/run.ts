// Runs a daemon: takes the lock, resumes the members, and serves the Local API on the Unix socket.
import { rmSync } from "node:fs";
import { createHandler } from "./api/routes";
import { Daemon, type DaemonOptions } from "./daemon";
import { Layout } from "./state/layout";
import { acquireLock, releaseLock } from "./state/lock";

export interface RunningDaemon {
  daemon: Daemon;
  socket: string;
  stop(): Promise<void>;
}

export function startDaemon(opts: DaemonOptions): RunningDaemon {
  const { lock, socket } = new Layout(opts.home).init();
  const l = acquireLock(lock);
  if (!l.ok) throw new Error(`a daemon is already running with pid ${l.pid}`);
  rmSync(socket, { force: true });

  let daemon: Daemon | undefined;
  let server: ReturnType<typeof Bun.serve>;
  try {
    daemon = new Daemon(opts);
    daemon.start();
    server = Bun.serve({
      unix: socket,
      // Inbox reads can wait forever. Bun's types omit this option for Unix sockets.
      ...({ idleTimeout: 0 } as {}),
      maxRequestBodySize: 1 << 20,
      fetch: createHandler(daemon),
    });
  } catch (e) {
    daemon?.stop();
    releaseLock(lock);
    throw e;
  }
  let stopped = false;
  const running = daemon;
  return {
    daemon: running,
    socket,
    async stop() {
      if (stopped) return;
      stopped = true;
      running.stop();
      await server.stop(true);
      rmSync(socket, { force: true });
      releaseLock(lock);
      running.log("stopped");
    },
  };
}
