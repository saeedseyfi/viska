import { startRelayServer } from "@viska/relay-server";
import { tmp } from "@viska/daemon/testing";

export * from "@viska/daemon/testing";

/** A short transfer stall time, so stall tests take seconds. */
export const STALL_MS = 1500;

/** A server relay on a free port of 127.0.0.1. */
export function testRelay(port = 0) {
  const dir = tmp("viska-r-");
  const r = startRelayServer({ hostname: "127.0.0.1", port, dataDir: dir });
  return { ...r, dir, url: `http://127.0.0.1:${r.server.port}` };
}
