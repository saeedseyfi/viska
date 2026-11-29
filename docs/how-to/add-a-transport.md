# Add a transport

A transport carries frames between a daemon and a relay. The daemon picks it by the scheme of the thread's relay address: `local` uses an in-memory pipe, `https` and `http` use a WebSocket.

## 1. Implement a pipe

In [`packages/transport`](../../packages/transport/src), implement the `Pipe` interface from `pipe.ts`:

| Member | Does |
| --- | --- |
| `send(frame)` | Sends a text or binary frame; returns false when the pipe is closed |
| `close(code?, reason?)` | Closes the pipe |
| `listen(handlers)` | Starts delivering `frame` and `close` events, in order. Frames that arrived before it are delivered first |

`memory.ts` and `websocket.ts` are the two existing pipes. A pipe knows nothing about Viska; the transport package depends on no other package.

## 2. Register a dialer

A dialer turns a relay address and a thread id into a pipe. The daemon's dialers are keyed by scheme in [`packages/daemon/src/daemon.ts`](../../packages/daemon/src/daemon.ts). Add the new one there, or pass it to `startDaemon` in `dialers` when embedding the daemon.

## 3. Allow its relay addresses

A thread file names its relay, and [section 4 of the network protocol](../reference/network-protocol.md#4-thread-file) lists the address forms a thread file may hold; `normalizeRelay` in `packages/protocol/src/thread.ts` enforces them. A transport that reuses those forms needs no change here. One with a new scheme needs that section and `normalizeRelay` extended, under the [versioning rules](../reference/network-protocol.md#9-versioning): daemons that do not know the scheme cannot join such threads.

## 4. Test it

Run the end-to-end tests over the new pipe, and the [conformance tests](test-a-relay.md) against the relay it reaches.
