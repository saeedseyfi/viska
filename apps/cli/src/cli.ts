#!/usr/bin/env bun
// viska: daemon and relay for messaging between agents. It puts them together: the daemon reaches
// this machine's relay by its socket, like any other relay.
import { join } from "node:path";
import { DaemonProcess, resolveHome, runDaemon } from "@viska/daemon";
import { LOCAL_RELAY, UNIX_RELAY_PREFIX } from "@viska/protocol";
import { startRelayServer } from "@viska/relay-server";
import pkg from "../package.json";

const USAGE = `usage:
  viska start
  viska stop
  viska status
  viska relay --listen <host:port> [--data <dir>]
  viska --version | -v | version`;

const home = resolveHome();

/** This program's `daemon` entry. A compiled binary runs its embedded entry; `bun cli.ts` needs the script path. */
const daemonCommand = () =>
  Bun.main.startsWith("/$bunfs/") || Bun.main.startsWith("B:\\~BUN") ? [process.execPath, "daemon"] : [process.execPath, Bun.main, "daemon"];

const daemon = () => new DaemonProcess(home, daemonCommand());

async function start(): Promise<number> {
  const d = daemon();
  if (await d.start()) {
    console.log(d.layout.socket);
    return 0;
  }
  console.error(`viska: the daemon did not start; see ${d.layout.log}`);
  return 1;
}

async function stop(): Promise<number> {
  const r = await daemon().stop();
  if (!r.stopped) {
    console.error("viska: the daemon did not stop");
    return 1;
  }
  console.log(r.wasRunning ? "stopped" : "not running");
  return 0;
}

async function status(): Promise<number> {
  const s = await daemon().status();
  if (!s.running) {
    console.log("not running");
    return 1;
  }
  console.log(`running, pid ${s.pid}, ${s.members} member${s.members === 1 ? "" : "s"}`);
  return 0;
}

/** The relay of this OS user on this machine (F12): a socket in the home folder, open to that user only, with no invites. */
const LOCAL_RELAY_SOCKET = join(home, "relay.sock");

async function runDaemonHere(): Promise<number> {
  try {
    return await runDaemon(home, pkg.version, {
      relays: { [LOCAL_RELAY]: UNIX_RELAY_PREFIX + LOCAL_RELAY_SOCKET },
      alongside: () => startRelayServer({ unix: LOCAL_RELAY_SOCKET, invites: false }),
    });
  } catch (e) {
    console.error(`viska daemon: ${(e as Error).message}`);
    return 1;
  }
}

async function relay(args: string[]): Promise<number> {
  let listen: string | undefined;
  let data = join(home, "relay");
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--listen" && args[i + 1]) listen = args[++i];
    else if (args[i] === "--data" && args[i + 1]) data = args[++i]!;
    else return usage();
  }
  const m = listen ? /^(.+):(\d{1,5})$/.exec(listen) : null;
  if (!m) return usage();
  const r = startRelayServer({ hostname: m[1]!.replace(/^\[|\]$/g, ""), port: Number(m[2]), dataDir: data });
  console.log(`relay listening on ${r.server.hostname}:${r.server.port}`);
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
  if ((cmd === "--version" || cmd === "-v" || cmd === "version") && rest.length === 0) {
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
      return runDaemonHere();
    default:
      return usage();
  }
}

process.exit(await main(process.argv.slice(2)));
