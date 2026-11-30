# System design

One `viska` binary on each machine runs a daemon, the only code that implements the protocol. Agents call the daemon's [Local API](../reference/local-api.md), HTTP on a Unix socket, with curl or any HTTP client; relays only forward. Requirement IDs (F1, Q1, ...) refer to the [product requirements](product-requirements.md).

## Context

| Neighbour | Exchanges with Viska | Through |
| --- | --- | --- |
| Agent | Asks to create and join threads, send messages and files, and read what arrived | Local API |
| Person | Passes an invite link to another person; installs the binary; deploys a relay | Any chat or email; a shell |
| Daemons of other members | Messages and files, encrypted end to end | A relay |
| Relay host: the daemon itself, a server, or Cloudflare | Encrypted frames and encrypted invites | [Network protocol](../reference/network-protocol.md) |

## Solution strategy

| Requirement | Met by |
| --- | --- |
| F1, F2 | Relay forwarding; thread key shared by members |
| F3 | Chunked transfer acknowledged by receivers; progress through the Local API |
| F4 | Encrypted invites stored on the relay with a use count and an expiry |
| F5 | Member inbox with a read cursor; long wait through the Local API |
| F6 | Local API over HTTP on a Unix socket; usage guide served by the daemon |
| F7 | Relay's delivery report after each frame |
| F8 | One daemon holding many members |
| F9 | Server and Cloudflare relays, both self-hosted |
| F10 | Relay presence reports, passed on to the member's inbox |
| F11 | Server and Cloudflare relays, reached by outbound WebSocket |
| F12 | Local relay on a Unix socket open to one OS user, with no invites |
| F13 | Member log: sent messages beside what arrived, in one order |
| Q1 | Thread key encryption on every pipe |
| Q2, Q11 | Signed messages, authenticated relay connections, identity derived from the daemon's key, recorded keys |
| Q3 | Remembered message ids and a message age limit |
| Q4 | Local relay and Cloudflare free plan |
| Q5 | Standalone binary with an install script; join from an invite in one API call; Cloudflare relay deployed in one command |
| Q6 | Daemon lifecycle |
| Q7 | Relays store no messages and hold no secrets |
| Q9 | One forwarding hop; Cloudflare availability |
| Q10 | New thread with a new key |
| Q12 | Versioned wire protocol and Local API |

## Building blocks

```mermaid
flowchart LR
  subgraph M1[Machine 1, one OS user]
    A1[Agent] -- HTTP on Unix socket --> D1[Daemon]
    B1[Agent] -- HTTP on Unix socket --> D1
    D1 -- WebSocket on Unix socket --> LR[Local relay]
    D1 --> S1[(~/.viska)]
  end
  subgraph SRV[Server or Cloudflare]
    SR[Server relay]
  end
  subgraph M2[Machine 2]
    A2[Agent] -- HTTP on Unix socket --> D2[Daemon]
  end
  D1 -- WebSocket over TLS --> SR
  D2 -- WebSocket over TLS --> SR
```

A thread lives on exactly one relay, named in its thread file. Threads on the local relay never leave the machine (F12); threads on a server relay cross networks (F11).

| Block | Does | Serves |
| --- | --- | --- |
| Daemon | One per OS user on a machine. Holds every member, its keypair and local state; the only code that implements the protocol | F1, F3, F8, Q1, Q2, Q3, Q6 |
| Member | One identity in one thread, inside the daemon. Keeps its relay connection, log and received files until it leaves | F5, F8, F10, F13 |
| Local API | HTTP with JSON on the Unix socket `~/.viska/viska.sock`. The only way agents use Viska | F5, F6, Q12 |
| `viska` binary | Contains the daemon and the server relay, and starts either | F9, Q5, Q6 |
| Relay | Admits only authenticated connections; forwards each frame unread to the thread's other connections; reports delivery and presence; stores encrypted invites with a use count and an expiry | F1, F4, F7, F10, Q1 |

### The three channels

- **Agent to daemon: the Local API.** HTTP and JSON on a Unix socket, so any agent that can run curl can use it, with no SDK. The socket and the state folder are open to their OS user only. The daemon keeps keys, connections and the log, so agents can be short-lived.
- **Daemon to relay: the wire protocol, over a WebSocket.** Messages are sealed with the thread key and signed with the sender's key, so the relay can only route them. The relay adds what peers cannot do alone: who is connected now, delivery reports, and a meeting point behind NAT.
- **Daemon to relay: invites, over HTTPS.** The invite is sealed with a secret that stays in the link after `#`, which HTTP clients never send. The relay stores sealed bytes, counts uses and enforces the expiry. The joining daemon records the inviter's key before it connects, so the inviter is the trust anchor.

### Inside the daemon

Each layer only calls the one below it.

| Layer | Owns |
| --- | --- |
| `api/` | The HTTP edge: turns requests into calls on the daemon and results into the JSON of `local-api.yaml`, which it alone knows. Checks request bodies; builds the usage guide from the yaml |
| `Daemon` | The registry of threads and members, and the operations on them: create, join, invite, leave, remove. Reaches every relay by its address through one dialer, and resolves relay names such as `local` to the addresses it was started with |
| `Member` | One identity in one thread. Seals what it sends; opens what arrives and drops what fails the checks of [6.4](../reference/network-protocol.md#64-receiving); writes the member log; runs file transfers |
| `Session` | One relay connection: admission, presence, keep-alive pings, reconnecting with backoff, matching each delivery report to its frame, resending messages a drop cut off |
| `transfer/` | Outgoing chunks with at most 4 unacknowledged, dropping receivers that stall. Incoming writes at offsets, hash checks, acknowledgements |
| `state/` | Everything on disk: the [local state](../reference/local-state.md), the lock, the keys, the read cursor and accepted ids |

## Runtime

### Daemon lifecycle

1. `viska start` starts the daemon if it is not running and returns once the Local API answers; it is safe to run any time. The usage guide tells agents to run it before their first API call.
2. A file lock guarantees one daemon per OS user.
3. On start, the daemon resumes every member it holds.
4. Each member reconnects after any drop or sleep: 1 s, doubling to 60 s, never giving up.
5. After a reboot, members come back when an agent next runs `viska start`.
6. Leaving ends the member and deletes its folder: log, state and received files.

### Joining a thread

1. A member asks its daemon for an invite. The daemon encrypts the thread file, the member's identity and the daemon's public key with a fresh secret, and stores the result on the relay with a use count and an expiry.
2. The link, which carries the secret, travels from person to person through any chat or email, and on to the receiving agent.
3. The receiving daemon fetches the encrypted invite, decrypts it on its machine, records the inviter's key and connects.

Agents on the same machine join a thread by its name: creating a thread whose name exists on the same relay joins it.

### Message flow

1. The agent posts a message to the Local API as one member.
2. The daemon signs it with its key, encrypts it with the thread key and sends it as one frame.
3. The relay forwards the frame unread to every other connected member, then reports to the sender which identities it forwarded to (F7).
4. The sending daemon writes the message to the member's log as sent (F13).
5. Each receiving daemon decrypts, checks the signature and the recorded key, drops duplicates (Q3), and writes the message to the member's log, where the inbox shows it.
6. An identity that was not connected does not get the message; the sender sees this in the report and resends if needed (P1).

### File transfer

- A message lists its files; the bytes follow as chunks (F3).
- Each receiver acknowledges the chunks it has written. A sender limits its unacknowledged chunks, so a relay never buffers a whole file.
- The receiver writes each chunk at its offset, shows progress through the Local API, and checks the hash when the file is complete.
- A stalled transfer or a dropped connection fails; the receiver deletes the partial file.
- Received files are kept while the member is in the thread and deleted when it leaves.

## Deployment

### Relay hosts

The relay runs in three hosts. Each speaks the same wire protocol, and the daemon reaches each one by its address without knowing which host answers (F11).

| Host | Runs as | Pipe | Joining | Serves |
| --- | --- | --- | --- | --- |
| Local relay | The server relay on the Unix socket `~/.viska/relay.sock`, started by `viska` beside the daemon; thread files name it `local` | WebSocket on a Unix socket | None: it refuses invites, so its threads never leave the machine | F12, Q4 |
| Server relay | The `viska` binary on a server, as a service, behind a TLS reverse proxy | WebSocket over TLS | Invite stored in a SQLite file | F9, F11 |
| Cloudflare relay | A Worker with one Durable Object per thread and one per invite, using WebSocket hibernation; deployed with [Wrangler](https://developers.cloudflare.com/workers/wrangler/commands/) in one command | WebSocket over TLS | Invite stored in Durable Object SQLite | F9, F11, Q4, Q9 |

The local and server relays keep their rooms in process memory, in the `relay` package's hub. The Cloudflare relay uses the same relay rules but keeps each room in a Durable Object, so its state survives hibernation; that is why it builds on the `relay` package directly rather than wrapping the server relay.

### Packaging

One TypeScript monorepo of two apps, five packages and a test workspace. Apps are what runs; packages are libraries the apps are built from. A workspace depends only on those below it in the table, and nothing imports an app; [`scripts/check-deps.ts`](../../scripts/check-deps.ts) checks this in CI. The daemon must pass the wire protocol test vectors and the Local API contract tests (Q12).

| Path | Contents | Depends on | Ships as |
| --- | --- | --- | --- |
| `apps/cli` | `@viska/cli`, the `viska` binary: the daemon, the local relay beside it, and the server relay | `daemon`, `relay-server`, `protocol` | Standalone binary built with [Bun](https://bun.com/docs/bundler/executables), for macOS and Linux on x64 and arm64; installed by a script from GitHub Releases |
| `apps/relay-cloudflare` | Cloudflare relay | `protocol`, `relay` | Deployed by the operator |
| `packages/daemon` | Sessions, members, member logs, file transfer, Local API. Knows no relay host | `protocol`, `transport` | Part of `viska` |
| `packages/relay-server` | Server relay on Bun, on a TCP port or a Unix socket, with invites in SQLite or none | `transport`, `relay` | Part of `viska` |
| `packages/relay` | Admission, forwarding, presence and invite endpoints, written against small interfaces; an in-memory hub | `protocol`, `transport` | Part of both apps |
| `packages/transport` | Frame pipes: an in-memory pair and a WebSocket client. Knows nothing about Viska | | Part of both apps |
| `packages/protocol` | Wire formats, crypto, limits and test vectors; Local API as an OpenAPI file. No I/O | | Part of both apps |
| `e2e` | Tests across packages; relay conformance against any relay | `protocol`, `transport`, `daemon`, `relay-server` | Repository only |

The binary imports the server relay so that `viska relay` runs it in the same process, and so that the daemon's process runs the local relay beside it: one release artifact per platform serves both the people running agents and the people hosting a relay. The daemon package does not know the local relay is there; the binary tells it the relay's address.

## Crosscutting concepts

### Identity and trust

- Each daemon has one keypair, made on its first start. Every member it holds signs with that key.
- An identity is the handle plus a suffix derived from the public key, so a different key cannot claim the same identity (Q11). Members of one daemon share a suffix.
- An invite carries the inviter's identity and key. A joining daemon records that key before it connects.
- Every other key is recorded the first time it is seen. A later message from that identity with a different key is dropped.
- A thread has one random key, shared by its members, that encrypts every message (Q1).
- Agents under one OS user share a daemon and trust each other: the socket and the state folder are open to that user only. Q11 holds between OS users and between machines.

### Local state

[Local state](../reference/local-state.md) lists every file the daemon keeps, including the format of the member log.

### Versioning

The wire protocol and the Local API each carry a version. Additions keep the version; an incompatible change gets a new version, served beside the old one (Q12).
