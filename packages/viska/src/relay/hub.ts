// An in-memory set of thread rooms. The local relay and the server relay both run on it.
import { HELLO_TIMEOUT_MS } from "../wire/control";
import { CLOSE_ERROR, onBinary, onClose, onOpen, onText, type Peer, type PeerState, type Room } from "./core";

export interface Sink {
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
}

export interface Connection {
  text(s: string): void;
  binary(b: Uint8Array): void;
  /** The pipe closed from the client side or failed. */
  closed(): void;
}

export class RelayHub {
  private rooms = new Map<string, Set<HubPeer>>();

  constructor(private helloTimeoutMs = HELLO_TIMEOUT_MS) {}

  connect(threadId: string, sink: Sink): Connection {
    let set = this.rooms.get(threadId);
    if (!set) this.rooms.set(threadId, (set = new Set()));
    const room: Room = { threadId, peers: () => set! };
    const peer = new HubPeer(sink, () => {
      set!.delete(peer);
      if (set!.size === 0) this.rooms.delete(threadId);
      clearTimeout(timer);
      onClose(room, peer.state);
    });
    set.add(peer);
    onOpen(peer);
    const timer = setTimeout(() => {
      if (!peer.state.identity) peer.close(CLOSE_ERROR, "no hello");
    }, this.helloTimeoutMs);
    return {
      text: (s) => !peer.gone && onText(room, peer, s),
      binary: (b) => !peer.gone && onBinary(room, peer, b),
      closed: () => peer.drop(),
    };
  }

  connectionCount(): number {
    let n = 0;
    for (const s of this.rooms.values()) n += s.size;
    return n;
  }
}

class HubPeer implements Peer {
  state: PeerState = { nonce: "", identity: null, replaced: false };
  gone = false;

  constructor(
    private sink: Sink,
    private onGone: () => void,
  ) {}

  send(data: string | Uint8Array) {
    if (this.gone) throw new Error("connection closed");
    this.sink.send(data);
  }

  close(code: number, reason: string) {
    if (this.gone) return;
    this.drop();
    this.sink.close(code, reason);
  }

  setState(s: PeerState) {
    this.state = s;
  }

  drop() {
    if (this.gone) return;
    this.gone = true;
    this.onGone();
  }
}
