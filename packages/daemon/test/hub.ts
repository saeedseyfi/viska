// A daemon whose `local` relay is a relay hub in memory, for tests of the daemon alone.
import { LOCAL_RELAY } from "@viska/protocol";
import { RelayHub } from "@viska/relay";
import { memoryPipePair } from "@viska/transport";
import type { Dialer } from "../src/session";
import { testDaemon, tmp } from "../src/testing";

/** The address the hub answers on; any address the daemon accepts would do. */
export const HUB_RELAY = "unix:/hub.sock";

/** Dials the hub for every relay address. */
export function hubDialer(hub = new RelayHub()): Dialer {
  return (_relay, threadId) => {
    const [client, relay] = memoryPipePair();
    hub.accept(threadId, relay);
    return client;
  };
}

/** A daemon that reaches `local` on a relay hub in memory. */
export function hubDaemon(home = tmp("viska-d-"), extra: Parameters<typeof testDaemon>[1] = {}) {
  return testDaemon(home, { relays: { [LOCAL_RELAY]: HUB_RELAY }, dial: hubDialer(), ...extra });
}
