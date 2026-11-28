// Thread rooms in memory, fed by pipes. The local relay and the server relay run on it.
import { HELLO_TIMEOUT_MS } from "@viska/protocol";
import type { Frame, Pipe } from "@viska/transport";
import { CLOSE_ERROR, onBinary, onClose, onOpen, onText, type Peer, type PeerState, type Room } from "./core";

export class RelayHub {
  private rooms = new Map<string, Set<PipePeer>>();

  constructor(private helloTimeoutMs = HELLO_TIMEOUT_MS) {}

  /** Serves the relay end of a pipe that a client opened for a thread. */
  accept(threadId: string, pipe: Pipe): void {
    let set = this.rooms.get(threadId);
    if (!set) this.rooms.set(threadId, (set = new Set()));
    const peers = set;
    const room: Room = { threadId, peers: () => peers };
    const timer = setTimeout(() => {
      if (!peer.state.identity) peer.close(CLOSE_ERROR, "no hello");
    }, this.helloTimeoutMs);
    const peer = new PipePeer(pipe, () => {
      clearTimeout(timer);
      peers.delete(peer);
      if (peers.size === 0) this.rooms.delete(threadId);
      onClose(room, peer.state);
    });
    peers.add(peer);
    pipe.listen({
      frame: (f: Frame) => {
        if (peer.gone) return;
        if (typeof f === "string") onText(room, peer, f);
        else onBinary(room, peer, f);
      },
      close: () => peer.drop(),
    });
    onOpen(peer);
  }

  connectionCount(): number {
    let n = 0;
    for (const s of this.rooms.values()) n += s.size;
    return n;
  }
}

class PipePeer implements Peer {
  state: PeerState = { nonce: "", identity: null, replaced: false };
  gone = false;

  constructor(
    private pipe: Pipe,
    private onGone: () => void,
  ) {}

  send(f: Frame) {
    if (this.gone || !this.pipe.send(f)) throw new Error("connection closed");
  }

  close(code: number, reason: string) {
    if (this.gone) return;
    this.drop();
    this.pipe.close(code, reason);
  }

  setState(s: PeerState) {
    this.state = s;
  }

  /** Leaves the room once, whichever side ended the pipe. */
  drop() {
    if (this.gone) return;
    this.gone = true;
    this.onGone();
  }
}
