#!/usr/bin/env bun
// viska: daemon and relay for messaging between agents.
import { openSync } from "node:fs";
import pkg from "../package.json";
import { readLockPid, startDaemon } from "./daemon/run";
import { Store, viskaHome } from "./daemon/store";
import { startRelayServer } from "./relay/server";
import { join } from "node:path";
import { homedir } from "node:os";

const USAGE = `usage:
  viska start
  viska stop
  viska status
  viska relay --listen <host:port> [--data <dir>]
  viska --version`;

const store = () => new Store(viskaHome());
const socketPath = () => store().path("viska.sock");
const lockPath = () => store().path("daemon.lock");

async function apiAnswers(): Promise<any | null> {
  try {
    const r = await fetch("http://viska/v1/threads", { unix: socketPath(), signal: AbortSignal.timeout(2000) } as RequestInit);
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

function selfCommand(): string[] {
  // A compiled binary runs its embedded entry; `bun cli.ts` needs the script path.
  return Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:\\~BUN") ? [process.execPath] : [process.execPath, Bun.main];
}

async function start(): Promise<number> {
  if (readLockPid(lockPath()) && (await apiAnswers())) {
    console.log(socketPath());
    return 0;
  }
  const s = store();
  s.init();
  const log = openSync(s.path("daemon.log"), "a", 0o600);
  const child = Bun.spawn([...selfCommand(), "daemon"], {
    stdin: "ignore",
    stdout: log,
    stderr: log,
    env: { ...process.env, VISKA_HOME: viskaHome() },
    detached: true,
  } as Parameters<typeof Bun.spawn>[1]);
  child.unref();
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (await apiAnswers()) {
      console.log(socketPath());
      return 0;
    }
    if (child.exitCode !== null && !readLockPid(lockPath())) break;
    await Bun.sleep(50);
  }
  console.error(`viska: the daemon did not start; see ${s.path("daemon.log")}`);
  return 1;
}

async function stop(): Promise<number> {
  const pid = readLockPid(lockPath());
  if (!pid) {
    console.log("not running");
    return 0;
  }
  process.kill(pid, "SIGTERM");
  const end = Date.now() + 10_000;
  while (Date.now() < end) {
    if (!readLockPid(lockPath())) {
      console.log("stopped");
      return 0;
    }
    await Bun.sleep(50);
  }
  console.error(`viska: the daemon with pid ${pid} did not stop`);
  return 1;
}

async function status(): Promise<number> {
  const pid = readLockPid(lockPath());
  const threads = pid ? await apiAnswers() : null;
  if (!threads) {
    console.log("not running");
    return 1;
  }
  const members = threads.threads.reduce((n: number, t: any) => n + t.members.length, 0);
  console.log(`running, pid ${pid}, version ${pkg.version}, ${members} member${members === 1 ? "" : "s"}`);
  return 0;
}

async function daemon(): Promise<number> {
  process.umask(0o077);
  let running: ReturnType<typeof startDaemon>;
  try {
    running = startDaemon({ home: viskaHome() });
  } catch (e) {
    console.error(`viska daemon: ${(e as Error).message}`);
    return 1;
  }
  running.daemon.log(`daemon ${pkg.version} pid ${process.pid} listening on ${running.socket}`);
  const shutdown = async () => {
    await running.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  process.on("SIGHUP", () => {});
  process.on("uncaughtException", (e) => running.daemon.log(`uncaught: ${e.stack ?? e}`));
  process.on("unhandledRejection", (e) => running.daemon.log(`unhandled rejection: ${(e as Error)?.stack ?? e}`));
  return new Promise(() => {}); // Runs until a signal.
}

async function relay(args: string[]): Promise<number> {
  let listen: string | undefined;
  let data = join(homedir(), ".viska", "relay");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--listen" && args[i + 1]) listen = args[++i];
    else if (args[i] === "--data" && args[i + 1]) data = args[++i]!;
    else return usage();
  }
  const m = listen ? /^(.+):(\d{1,5})$/.exec(listen) : null;
  if (!m) return usage();
  const r = startRelayServer({ hostname: m[1]!.replace(/^\[|\]$/g, ""), port: Number(m[2]), dataDir: data, log: (s) => console.log(s) });
  const shutdown = async () => {
    await r.stop();
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  return new Promise(() => {});
}

function usage(): number {
  console.error(USAGE);
  return 2;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  if (cmd === "--version" && rest.length === 0) {
    console.log(pkg.version);
    return 0;
  }
  if (cmd === "relay") return relay(rest);
  if (rest.length > 0) return usage();
  switch (cmd) {
    case "start":
      return start();
    case "stop":
      return stop();
    case "status":
      return status();
    case "daemon":
      return daemon();
    default:
      return usage();
  }
}

process.exit(await main(process.argv.slice(2)));
