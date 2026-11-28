// Relay behaviour of the wire protocol (section 5), whatever carries the connections.
// A host stores the peers of each room and calls these handlers; everything else happens here.
import {
  b64url,
  checkHello,
  HELLO_TIMEOUT_MS,
  MAX_CONNECTIONS,
  MAX_FRAME,
  PING,
  PONG,
  parseControl,
  type Control,
  type RelayErrorCode,
} from "@viska/protocol";

export interface PeerState {
  /** Identifies the connection across the host's objects for it. */
  cid: string;
  /** The challenge nonce sent to this connection. */
  nonce: string;
  openedAt: number;
  /** Set once admitted. */
  identity: string | null;
  /** Set when a newer connection of the same identity replaced this one. */
  replaced: boolean;
  closed: boolean;
}

export interface Peer {
  readonly state: PeerState;
  setState(s: PeerState): void;
  /** Sends a frame; false when the connection is gone. */
  send(data: string | Uint8Array): boolean;
  /** Closes the connection; called at most once. */
  close(code: number, reason: string): void;
}

export interface Room {
  readonly threadId: string;
  /** The room's connections; closed ones may still be listed. */
  peers(): Iterable<Peer>;
}

const CLOSE_ERROR = 1008;
const CLOSE_TOO_LARGE = 1009;
const CLOSE_REPLACED = 4000;

const randomId = () => b64url(crypto.getRandomValues(new Uint8Array(12)));
const control = (p: Peer, c: Control) => p.send(JSON.stringify(c));

function admitted(room: Room, except?: Peer): Peer[] {
  const out: Peer[] = [];
  for (const p of room.peers()) {
    const s = p.state;
    if (!s.closed && s.identity && !s.replaced && s.cid !== except?.state.cid) out.push(p);
  }
  return out;
}

/** A new connection: sends the challenge. Returns its hello deadline, when the host calls `sweep`. */
export function onOpen(peer: Peer, now = Date.now()): number {
  const nonce = b64url(crypto.getRandomValues(new Uint8Array(32)));
  peer.setState({ cid: randomId(), nonce, openedAt: now, identity: null, replaced: false, closed: false });
  control(peer, { type: "challenge", nonce });
  return now + HELLO_TIMEOUT_MS;
}

export function onText(room: Room, peer: Peer, text: string): void {
  if (peer.state.closed) return;
  if (text === PING) {
    peer.send(PONG);
    return;
  }
  if (peer.state.identity) return;
  const msg = parseControl(text);
  if (msg?.type !== "hello") return;
  const identity = checkHello(room.threadId, peer.state.nonce, msg);
  if (!identity) return refuse(room, peer, "bad_hello");
  const others = admitted(room, peer);
  const older = others.find((p) => p.state.identity === identity);
  if (!older && others.length >= MAX_CONNECTIONS) return refuse(room, peer, "thread_full");
  peer.setState({ ...peer.state, identity });
  if (older) {
    older.setState({ ...older.state, replaced: true });
    close(room, older, CLOSE_REPLACED, "replaced");
  }
  const rest = others.filter((p) => p !== older);
  control(peer, { type: "admitted", present: rest.map((p) => p.state.identity!) });
  if (!older) for (const p of rest) control(p, { type: "joined", identity });
}

export function onBinary(room: Room, peer: Peer, frame: Uint8Array): void {
  const s = peer.state;
  if (s.closed || !s.identity || s.replaced) return;
  if (frame.length > MAX_FRAME) return refuse(room, peer, "too_large", CLOSE_TOO_LARGE);
  const to = admitted(room, peer)
    .filter((p) => p.send(frame))
    .map((p) => p.state.identity!);
  control(peer, { type: "delivered", to });
}

/** The connection ended on the client's side or failed. Safe to call for a connection already closed. */
export function onClosed(room: Room, peer: Peer): void {
  if (peer.state.closed) return;
  peer.setState({ ...peer.state, closed: true });
  reportLeft(room, peer);
}

/** Closes connections that sent no valid hello in time. Returns when the next deadline falls, or Infinity. */
export function sweep(room: Room, now = Date.now()): number {
  let next = Infinity;
  for (const p of room.peers()) {
    const s = p.state;
    if (s.closed || s.identity) continue;
    const deadline = s.openedAt + HELLO_TIMEOUT_MS;
    if (deadline <= now) close(room, p, CLOSE_ERROR, "no hello");
    else next = Math.min(next, deadline);
  }
  return next;
}

function refuse(room: Room, peer: Peer, code: RelayErrorCode, closeCode = CLOSE_ERROR) {
  control(peer, { type: "error", code });
  close(room, peer, closeCode, code);
}

function close(room: Room, peer: Peer, code: number, reason: string) {
  if (peer.state.closed) return;
  peer.setState({ ...peer.state, closed: true });
  peer.close(code, reason);
  reportLeft(room, peer);
}

function reportLeft(room: Room, peer: Peer) {
  const { identity, replaced } = peer.state;
  if (!identity || replaced) return;
  const rest = admitted(room, peer);
  if (rest.some((p) => p.state.identity === identity)) return;
  for (const p of rest) control(p, { type: "left", identity });
}
