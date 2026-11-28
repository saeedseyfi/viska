// Relay behaviour of the wire protocol, section 5, independent of the pipe.
// Hosts (local, server, Cloudflare) supply peers and call these handlers.
import { b64url } from "../wire/encoding";
import { checkHello, MAX_CONNECTIONS, PING, PONG, parseControl, type Control } from "../wire/control";
import { MAX_FRAME } from "../wire/message";

export interface PeerState {
  /** The challenge nonce sent to this connection. */
  nonce: string;
  /** Set once admitted. */
  identity: string | null;
  /** Set when a newer connection of the same identity replaced this one. */
  replaced: boolean;
}

export interface Peer {
  /** Identifies the connection when hosts make a new Peer object per call. Defaults to the object itself. */
  readonly key?: unknown;
  send(data: string | Uint8Array): void;
  close(code: number, reason: string): void;
  readonly state: PeerState;
  setState(s: PeerState): void;
}

export interface Room {
  readonly threadId: string;
  peers(): Iterable<Peer>;
}

export const CLOSE_ERROR = 1008;
export const CLOSE_TOO_LARGE = 1009;
export const CLOSE_REPLACED = 4000;

const sendControl = (p: Peer, c: Control) => p.send(JSON.stringify(c));

/** For messages to other connections: one that is going away gets its own close handling. */
function tell(p: Peer, c: Control) {
  try {
    sendControl(p, c);
  } catch {}
}

const keyOf = (p: Peer) => p.key ?? p;

function admittedPeers(room: Room, except?: Peer): Peer[] {
  const skip = except && keyOf(except);
  const out: Peer[] = [];
  for (const p of room.peers()) if (keyOf(p) !== skip && p.state.identity && !p.state.replaced) out.push(p);
  return out;
}

/** A new connection: returns its state and sends the challenge. */
export function onOpen(peer: Peer, nonce = b64url(crypto.getRandomValues(new Uint8Array(32)))): PeerState {
  const state: PeerState = { nonce, identity: null, replaced: false };
  peer.setState(state);
  sendControl(peer, { type: "challenge", nonce });
  return state;
}

export function onText(room: Room, peer: Peer, text: string): void {
  if (text === PING) {
    peer.send(PONG);
    return;
  }
  if (peer.state.identity) return; // Admitted: no other client control messages are defined.
  const msg = parseControl(text);
  if (!msg || msg.type !== "hello") return;
  const identity = checkHello(room.threadId, peer.state.nonce, msg);
  if (!identity) {
    sendControl(peer, { type: "error", code: "bad_hello" });
    peer.close(CLOSE_ERROR, "bad_hello");
    return;
  }
  const others = admittedPeers(room, peer);
  const older = others.find((p) => p.state.identity === identity);
  if (!older && others.length >= MAX_CONNECTIONS) {
    sendControl(peer, { type: "error", code: "thread_full" });
    peer.close(CLOSE_ERROR, "thread_full");
    return;
  }
  peer.setState({ ...peer.state, identity });
  if (older) {
    older.setState({ ...older.state, replaced: true });
    older.close(CLOSE_REPLACED, "replaced");
  }
  const rest = older ? others.filter((p) => keyOf(p) !== keyOf(older)) : others;
  sendControl(peer, { type: "admitted", present: rest.map((p) => p.state.identity!) });
  if (!older) for (const p of rest) tell(p, { type: "joined", identity });
}

export function onBinary(room: Room, peer: Peer, frame: Uint8Array): void {
  if (!peer.state.identity || peer.state.replaced) return;
  if (frame.length > MAX_FRAME) {
    sendControl(peer, { type: "error", code: "too_large" });
    peer.close(CLOSE_TOO_LARGE, "too_large");
    return;
  }
  const to: string[] = [];
  for (const p of admittedPeers(room, peer)) {
    try {
      p.send(frame);
      to.push(p.state.identity!);
    } catch {
      // A failed send means the connection is gone; its close reports `left`.
    }
  }
  sendControl(peer, { type: "delivered", to });
}

/** A connection closed. Call once per connection, after it is gone from room.peers(). */
export function onClose(room: Room, state: PeerState): void {
  if (!state.identity || state.replaced) return;
  const rest = admittedPeers(room);
  if (rest.some((p) => p.state.identity === state.identity)) return; // Another connection holds the identity.
  for (const p of rest) tell(p, { type: "left", identity: state.identity });
}
