import { join } from "node:path";
import { LOCAL_RELAY, UNIX_RELAY_PREFIX } from "@viska/protocol";
import { startRelayServer } from "@viska/relay-server";
import { testDaemon, tmp } from "@viska/daemon/testing";

export * from "@viska/daemon/testing";

/** A short transfer stall time, so stall tests take seconds. */
export const STALL_MS = 1500;

/** A server relay on a free port of 127.0.0.1. */
export function testRelay(port = 0) {
  const dir = tmp("viska-r-");
  const r = startRelayServer({ hostname: "127.0.0.1", port, dataDir: dir });
  return { ...r, dir, url: `http://127.0.0.1:${r.server.port}` };
}

/**
 * A daemon put together as the cli does: its `local` relay is a server relay on a Unix socket
 * in the daemon's home, with no invites, started beside the daemon.
 */
export function testLocalDaemon(home = tmp("viska-d-")) {
  const socket = join(home, "relay.sock");
  return testDaemon(home, {
    relays: { [LOCAL_RELAY]: UNIX_RELAY_PREFIX + socket },
    alongside: () => startRelayServer({ unix: socket, invites: false }),
  });
}
