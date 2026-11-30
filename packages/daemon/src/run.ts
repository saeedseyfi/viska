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

/** Something that runs beside the daemon, such as the relay a launcher gives it. */
export interface Service {
  stop(): Promise<void> | void;
}

export interface StartOptions extends DaemonOptions {
  /** Starts once the daemon holds its lock and before members connect; stops after the daemon. */
  alongside?: () => Service;
}

export function startDaemon(opts: StartOptions): RunningDaemon {
  const { lock, socket } = new Layout(opts.home).init();
  const l = acquireLock(lock);
  if (!l.ok) throw new Error(`a daemon is already running with pid ${l.pid}`);
  rmSync(socket, { force: true });

  let daemon: Daemon | undefined;
  let service: Service | undefined;
  let server: ReturnType<typeof Bun.serve>;
  try {
    service = opts.alongside?.();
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
    Promise.resolve(service?.stop()).catch(() => {});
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
      await service?.stop();
      rmSync(socket, { force: true });
      releaseLock(lock);
      running.log("stopped");
    },
  };
}

