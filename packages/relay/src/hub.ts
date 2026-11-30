// Rooms in memory, fed by pipes. The server relay runs on it, on a TCP port or a Unix socket.
import type { Pipe } from "@viska/transport";
import { onBinary, onClosed, onOpen, onText, sweep, type Peer, type PeerState, type Room } from "./core";

export class RelayHub {
  private rooms = new Map<string, Set<Peer>>();

  /** Serves the relay end of a pipe that a client opened for a thread. */
  accept(threadId: string, pipe: Pipe): void {
    let peers = this.rooms.get(threadId);
    if (!peers) this.rooms.set(threadId, (peers = new Set()));
    const room: Room = { threadId, peers: () => peers };
    let state = {} as PeerState;
    const peer: Peer = {
      get state() {
        return state;
      },
      setState: (s) => void (state = s),
      send: (f) => pipe.send(f),
      close: (code, reason) => pipe.close(code, reason),
    };
    peers.add(peer);
    const deadline = setTimeout(() => sweep(room), onOpen(peer) - Date.now());
    pipe.listen({
      frame: (f) => (typeof f === "string" ? onText(room, peer, f) : onBinary(room, peer, f)),
      close: () => {
        clearTimeout(deadline);
        onClosed(room, peer);
        peers.delete(peer);
        if (peers.size === 0) this.rooms.delete(threadId);
      },
    });
  }
}
