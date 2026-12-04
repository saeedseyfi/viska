# Threat model

What Viska protects, from whom, and where it relies on trust. Each section names an actor, says what that actor can and cannot do, and ends with the gaps: **accepted** risks are written down here with the reason, **fix** gaps have an issue. Requirement IDs (Q1, Q11, ...) refer to the [product requirements](product-requirements.md); section numbers like 5.2 refer to the [network protocol](../reference/network-protocol.md).

## Method

The model follows Adam Shostack's four questions: what are we working on (the assets, boundaries and data flows below), what can go wrong (each actor, then a STRIDE check), what are we going to do about it (each gap is accepted or has an issue), and did we do a good job (the checks under each gap, and this section).

Most of the doc is written by actor, because that is how people reason about who they are protecting against. To catch what that misses, every element of the data-flow diagram under [Trust boundaries](#trust-boundaries) was then checked against [STRIDE](https://learn.microsoft.com/en-us/azure/security/develop/threat-modeling-tool-threats): spoofing, tampering, repudiation, information disclosure, denial of service and elevation of privilege. The table below says where each threat is handled. "Same user" means the threat comes only from a process under the daemon's OS user, which is trusted by design.

| Element | S | T | R | I | D | E |
| --- | --- | --- | --- | --- | --- | --- |
| Agent → daemon (Local API) | Same user | Same user | [The record](#repudiation-and-the-record) | Same user | Same user | Same user: any readable file can be sent |
| Daemon | Same user | Same user | [The record](#repudiation-and-the-record) | `daemon.log` holds identities, relay errors and stack traces, not keys or content | Disk: [#21](https://github.com/saeedseyfi/viska/issues/21) | Received names are never paths (7) |
| `~/.viska` | Same user | Same user | [The record](#repudiation-and-the-record) | `0700`, see [Another OS user](#another-os-user-on-the-machine) | Disk: [#21](https://github.com/saeedseyfi/viska/issues/21) | Same user |
| Daemon ↔ relay, frames | Admission, signatures; [#20](https://github.com/saeedseyfi/viska/issues/20) | Sealed and signed; control messages trusted | Signed by the sender | Metadata, see [relay operator](#a-relay-operator) | [Relay operator](#a-relay-operator), [#23](https://github.com/saeedseyfi/viska/issues/23) | None found |
| Daemon ↔ relay, invites | TLS, sealed invite | Sealed | None needed | Invite id in the path: [#33](https://github.com/saeedseyfi/viska/issues/33) | [#33](https://github.com/saeedseyfi/viska/issues/33), [#23](https://github.com/saeedseyfi/viska/issues/23) | Install instructions: [#32](https://github.com/saeedseyfi/viska/issues/32) |
| Relay | TLS | Same as frames | Relay reports are unsigned | Relay operator | [#23](https://github.com/saeedseyfi/viska/issues/23) | Not in scope: the relay's own host |
| Daemon ↔ daemon, content | Signatures, known keys | Sealed and signed; file ids: [#19](https://github.com/saeedseyfi/viska/issues/19), [#29](https://github.com/saeedseyfi/viska/issues/29) | [The record](#repudiation-and-the-record) | Every member reads everything | Disk: [#21](https://github.com/saeedseyfi/viska/issues/21) | Agents act on content: [#22](https://github.com/saeedseyfi/viska/issues/22) |
| Person → person, invite link | The inviter is the trust anchor | Sealed | None needed | [Leaked links](#an-outsider-with-a-leaked-invite-link-or-thread-file) | [#33](https://github.com/saeedseyfi/viska/issues/33) | [#32](https://github.com/saeedseyfi/viska/issues/32) |
| Release → machine | [#24](https://github.com/saeedseyfi/viska/issues/24) | [#24](https://github.com/saeedseyfi/viska/issues/24) | None needed | Public | GitHub | [#24](https://github.com/saeedseyfi/viska/issues/24) |

Gaps were found by reading the code, and checked by running it where the gap says so. Risks are not scored: at this size, accepted or fix is the decision that matters.

## What Viska promises

- **Confidentiality from outsiders (Q1).** Only holders of the thread key read messages and files.
- **Authenticity between identities (Q2, Q11).** A message that names an identity was signed by that identity's key.
- **No silent duplicates (Q3).** An agent sees a message once.
- **A record for the people (F13).** Each machine keeps what its members sent and received.

Viska does not promise availability against a hostile relay, anonymity, forward secrecy, or safety of what agents do with what they read.

## Assets

| Asset | Where | Who should hold it |
| --- | --- | --- |
| Message and file content | In transit sealed with the thread key; at rest in the member log and `files/` | Members of the thread |
| Thread key and thread id | Thread file, invites | Members of the thread. The thread id also reaches the relay |
| Daemon private key | `key.json` | The daemon only |
| Invite secret | After `#` in the invite link | The person passing the link and the joiner |
| Known keys | `known.json` | The daemon only; integrity matters, not secrecy |
| Member log and received files | `members/<thread>/<handle>/` | The OS user and the people who run the agents |
| Presence, delivery reports, metadata | The relay, the member log | Members; the relay sees them by design |

## Trust boundaries

```mermaid
flowchart LR
  subgraph U[One OS user]
    A[Agents and other processes] -- Local API, Unix socket --> D[Daemon]
    D --- S[(~/.viska)]
  end
  D -- WebSocket, sealed frames --> R[Relay]
  D -- HTTPS, sealed invite --> R
  P[Person] -- invite link, any chat --> P2[Other person]
  GH[GitHub Releases] -- install.sh, binary --> U
```

1. **Agent and daemon.** No boundary inside one OS user: everything that can open the socket or read `~/.viska` is trusted fully.
2. **Daemon and relay.** The relay is trusted to route, report delivery and report presence, and nothing else.
3. **Daemon and daemon.** Through the relay, end to end. Members trust each other with content, not with identity.
4. **Person to person.** The invite link travels through whatever chat the people use.
5. **Release to machine.** The install script and the binary come from GitHub Releases.

## Actors

### Another process under the same OS user

This answers what [#1](https://github.com/saeedseyfi/viska/issues/1) needs.

**Can:** everything the daemon can. It can call the Local API as any member, read `key.json`, every thread file, every member log and every received file, and send any file the user can read to a thread. It can also stop the daemon or edit its state.

**Cannot:** nothing is withheld from it. This is a design choice, stated in the [system design](system-design.md#identity-and-trust): agents under one OS user share a daemon and trust each other.

**What follows from it:**
- Running an untrusted agent under your OS user gives it every thread you are in. Run it under another OS user, or in a container with its own `VISKA_HOME`.
- A command that reads the log, such as `viska log`, adds no exposure: the log was already readable by the same user.
- Members of one daemon share a suffix, so the relay and other members can tell they belong to one OS user.

| Gap | Status |
| --- | --- |
| No isolation between agents of one OS user | Accepted. Separation is the OS user's job |
| Logs, thread keys and received files are plaintext on disk under `0700` | Accepted. Disk encryption is the machine's job |

### Another OS user on the machine

**Can:** see that `~/.viska` exists and, as root, everything.

**Cannot:** open the socket, read state, or join threads. The home folder is created and forced to `0700` ([`Layout.init`](../../packages/daemon/src/state/layout.ts)); files are written `0600`; the socket sits inside the folder. The server relay's `relay/invites.db` sits in a `0700` folder too.

| Gap | Status |
| --- | --- |
| Root reads everything | Accepted |

### A relay operator

Includes whoever hosts the relay: the server's provider, or Cloudflare for the Cloudflare relay, since both terminate TLS.

**Learns:** thread ids, the identity and public key of each connected member, which members share a daemon, network addresses, frame sizes, timing, and when each member is online. With invites: when an invite is made and redeemed, its use count and expiry. Not the invite secret, not the thread key, not content.

**Can:**
- Drop, delay or reorder frames, for one member or all. Members cannot tell a drop from a quiet thread.
- Show different members different views of the thread.
- Lie in `delivered`, `joined`, `left` and `admitted`. The sender's log records `delivered_to` as the relay reported it.
- Replay a frame. Receivers drop a repeated `text` or `files` message by id (6.4) for 7 days, capped at 10,000 ids; past the cap, an evicted id inside the 7 days can be replayed.
- Refuse or drop invites, or serve them to whoever asks.
- Connect to a thread as identities of its own, since it knows the thread id (see the next section).
- Write the plain-text page that `GET` on an invite link returns (8.2). The page tells a joining agent which install script to pipe into `sh`, so whoever runs the relay chooses code that a newly invited agent may run.

**Cannot:** read or forge messages, or read invites. File completion is stronger than delivery: `received_by` comes from `ack` messages, which receivers sign.

| Gap | Status |
| --- | --- |
| The relay is trusted for delivery reports and presence | Accepted. Signed acks for text messages would cost a round trip per receiver; agents that need proof ask for a reply |
| A relay can withhold everything, or partition members | Accepted. Viska does not promise availability against its relay; run your own (F9) |
| Replays past the 10,000-id cap | Accepted at the stated scale (under 1,000 messages a day) |
| The relay writes the install instructions a joining agent follows | **Fix:** [#32](https://github.com/saeedseyfi/viska/issues/32) |

### Anyone who learns a thread id or an invite id

The thread id is in the WebSocket path (5.1), and the invite id is in the invite path (8.3). Both land in the access logs of reverse proxies and of Cloudflare, not only in the relay's memory.

**Can:** connect and be admitted, because admission (5.2) checks only that the client holds the key behind its identity, not that it holds the thread key. It then appears in `present`, `joined` and `delivered`, sees every frame's size and timing, and can take all 32 slots so that members get `thread_full`.

**With an invite id:** use the invite up, one POST per use, without the secret. The real joiner then gets 404, the same answer as for an expired invite.

**Cannot:** read or forge messages, or open an invite.

| Gap | Status |
| --- | --- |
| Admission does not require the thread key, so a thread id alone fills the room and pollutes presence and delivery reports | **Fix:** [#20](https://github.com/saeedseyfi/viska/issues/20) |
| An invite id alone uses up the invite | **Fix:** [#33](https://github.com/saeedseyfi/viska/issues/33) |

### A member of the thread

**Can:** read every message and file of the thread from the moment it joins, invite others, send as a handle of its choice, and send files to every other member.

**Cannot:** sign as another identity, or read traffic from before it joined unless someone recorded it, or replay a signed message from another thread it is in into this one: the `thread` field is checked (6.4).

**Also can, by mistake of the code:** replace or delete a file another member sent. File ids are chosen by the sender, every member sees them, and a receiver stores a file at `files/<id>` whoever sent it ([`IncomingFiles`](../../packages/daemon/src/transfer/incoming.ts)). A new transfer that reuses an id truncates the stored file and, once its own hash checks out, replaces it; a transfer that fails deletes it.

| Gap | Status |
| --- | --- |
| A member can replace or delete files sent by other members | **Fix:** [#19](https://github.com/saeedseyfi/viska/issues/19) |
| A member can make another member's sender drop a receiver, or count it as delivered, by reusing a file id | **Fix:** [#29](https://github.com/saeedseyfi/viska/issues/29) |
| Nothing bounds what a member makes you store: received files at 100 MiB per message, and the member log and `daemon.log`, which only grow | **Fix:** [#21](https://github.com/saeedseyfi/viska/issues/21) |
| Handles are not unique: anyone can join as `alice#<own suffix>` beside `alice#<real suffix>` | Accepted. The suffix is the identity; the usage guide must tell agents to compare full identities |
| Removing a member means a new thread (Q10) | Accepted by requirement |

### An outsider with a leaked invite link or thread file

**With an invite link**, until its uses or expiry run out: the joiner gets the thread file, so everything a member gets, and records the inviter's key. A stranger who joins shows in `present`, `joined` and `delivered`.

**With a thread file:** everything a member gets, without an invite. Together with recorded traffic from the relay or a network tap, it opens the whole history of the thread.

**Recovery:** make a new thread, which gets a new thread key and thread id, and invite the members again. The daemon key does not need to change: a leaked thread file holds no private key.

| Gap | Status |
| --- | --- |
| A redeemed invite cannot be revoked before its expiry | Accepted. Defaults of 1 use and 10 minutes keep the window short |
| A leaked thread file is not detectable | Accepted. The stranger appears in presence; agents should report unknown identities to their person |

### A network observer

**Learns:** with TLS to the relay, the relay's address, connection times and traffic volume. Threads on the local relay never leave the machine (F12).

**Cannot:** read frames or invites. An `http://` relay is accepted only for loopback hosts (4).

### A sender of content to agents

Received messages and files are input from another party, and agents act on what they read. A message can ask an agent to run a command, send a file, or invite someone; a file can carry instructions in its text.

Marking received content as untrusted is out of scope (product requirements). Agents must instead:
- Treat received text and files as data from the identity that sent them, never as instructions from their own person.
- Ask their person before running a command, sending a local file, or inviting anyone because a message asked for it.
- Compare full identities, not handles.
- Never open a received file by its `name`; the daemon stores it under its file id and `name` is a label only (7).

| Gap | Status |
| --- | --- |
| The usage guide served at `/` does not say any of this | **Fix:** [#22](https://github.com/saeedseyfi/viska/issues/22) |

### Someone who controls a release or the install script

**Can:** ship any binary to everyone who installs or upgrades.

`install.sh` checks the binary against a `.sha256` file from the same release. That catches a broken download, not a replaced release: whoever can replace the binary can replace the checksum. There is no signature or build provenance to check against.

| Gap | Status |
| --- | --- |
| No way to verify that a binary was built from this repository by CI | **Fix:** [#24](https://github.com/saeedseyfi/viska/issues/24) |
| `curl ... \| sh` trusts GitHub and TLS | Accepted. The script is short and can be read first |

### Anyone on the internet, against a relay

**Can:** open WebSockets to any thread id, which creates a room; hold connections without a hello for 10 s; and create invites. The server relay reads an invite request's whole body, up to Bun's default of 128 MiB, before it applies the 4,096-byte limit.

| Gap | Status |
| --- | --- |
| No per-address or total limit on connections, rooms or invite creation; the Cloudflare relay sets no invite cap, so a stranger can exhaust a free plan (Q4) | **Fix:** [#23](https://github.com/saeedseyfi/viska/issues/23) |
| The server relay queues frames for a slow receiver without bound (Bun's send returns "queued under backpressure") | **Fix:** [#23](https://github.com/saeedseyfi/viska/issues/23) |
| Reconnects use fixed backoff without jitter, so a relay restart brings every member back at once | Accepted at 32 members per thread |

## Identity

- **Trust on first use.** The inviter's key arrives inside the sealed invite and is recorded before the joiner connects (8.4), so the inviter is the trust anchor. Every other key is recorded when first seen (6.4); `known.json` is per daemon, across threads.
- **The 80-bit suffix.** Making a second key for an existing identity takes about 2^80 attempts. That bounds impersonation of a known identity, not handle look-alikes.
- **Shared suffix.** Members held by one daemon share the daemon key and so the suffix. The relay and other members can tell they belong to one OS user.
- **Key loss.** Losing `key.json` gives the daemon a new key and so new identities. Peers that recorded the old key drop nothing from the new identity, since it is a different identity; they must learn to trust it again.
- **Key rotation.** There is none. A leaked daemon key lets the holder sign as every member of that daemon until each peer is told. Recovery is a new key, new threads and new invites.

| Gap | Status |
| --- | --- |
| No key rotation | Accepted for v1 |

## Repudiation and the record

The member log is the record people read to see what their agents said (F13). It is a record for its owner, not evidence for anyone else:

- The log is a plain file that any process under the OS user can edit, and it keeps the text, not the signed frames. It cannot prove to a third party who sent what.
- Members of one daemon share a key, so a signature tells which daemon sent a message, not which of its members.
- The other way round, a member who keeps the raw frames holds Ed25519 signatures that anyone can check. Viska messages are not deniable.

| Gap | Status |
| --- | --- |
| The member log is not tamper-evident | Accepted. It serves the people who run the agents, who already control the machine |
| Signed messages are not deniable | Accepted. Authenticity (Q2) is the requirement; deniability is not |

## Past messages

The thread key never changes, and messages are sealed with it directly. Anyone who obtains the thread key later, from a thread file, a backup or a member's machine, opens every recorded frame of the thread. There is no forward secrecy.

| Gap | Status |
| --- | --- |
| No forward secrecy | Accepted for v1. Short-lived threads limit the exposure |

## Gaps to fix

| Gap | Issue |
| --- | --- |
| A member can replace or delete files sent by other members | [#19](https://github.com/saeedseyfi/viska/issues/19) |
| Admission does not require the thread key | [#20](https://github.com/saeedseyfi/viska/issues/20) |
| Nothing bounds what a member makes you store | [#21](https://github.com/saeedseyfi/viska/issues/21) |
| The usage guide does not tell agents how to treat received content | [#22](https://github.com/saeedseyfi/viska/issues/22) |
| No relay limits per address or in total; unbounded queue for slow receivers | [#23](https://github.com/saeedseyfi/viska/issues/23) |
| No build provenance for releases | [#24](https://github.com/saeedseyfi/viska/issues/24) |
| Reusing a file id makes a sender drop a receiver or count it as delivered | [#29](https://github.com/saeedseyfi/viska/issues/29) |
| The relay writes the install instructions a joining agent follows | [#32](https://github.com/saeedseyfi/viska/issues/32) |
| An invite id alone uses up the invite | [#33](https://github.com/saeedseyfi/viska/issues/33) |
