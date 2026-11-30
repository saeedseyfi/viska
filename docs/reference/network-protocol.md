# Network protocol

This document specifies what daemons and relays exchange. The key words MUST, MUST NOT, SHOULD and MAY are used as in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119.html). Test vectors for every format are in [`packages/protocol/vectors`](../../packages/protocol/vectors), and every number below is in [`packages/protocol/src/limits.ts`](../../packages/protocol/src/limits.ts).

## 1. Terminology

| Term | Meaning |
| --- | --- |
| Thread | A conversation, with a thread id and a thread key |
| Member | One identity taking part in a thread |
| Client | A daemon acting for one member on one relay connection |
| Relay | Forwards frames between the clients connected to a thread |
| Frame | One WebSocket message. Text frames carry relay control messages; binary frames carry encrypted messages |
| Message | The signed and encrypted unit that members exchange |

## 2. Conventions

- JSON is UTF-8.
- Binary values inside JSON are base64url without padding ([RFC 4648](https://rfc-editor.org/rfc/rfc4648.html), section 5).
- Times are [RFC 3339](https://rfc-editor.org/rfc/rfc3339.html) in UTC.
- Signatures are Ed25519 ([RFC 8032](https://rfc-editor.org/rfc/rfc8032.html)).
- `secretbox` is XSalsa20-Poly1305, as in `crypto_secretbox_easy` of [libsodium](https://doc.libsodium.org/secret-key_cryptography/secretbox).
- `seal(key, plaintext)` is a fresh random 24-byte nonce followed by `secretbox(plaintext, nonce, key)`.
- The protocol version `v` is 1.

## 3. Keys and identifiers

| Value | Format |
| --- | --- |
| Thread id | A random UUID, version 4, in lowercase. It is a secret |
| Thread key | 32 random bytes |
| Daemon keypair | Ed25519. One per daemon, used by every member it holds |
| Identity | `<handle>#<suffix>`, for example `saeed#k7f3m2qxp4w5r2ta`. The handle is 1 to 32 characters from `a-z`, `0-9` and `-`. The suffix is the first 16 characters of the lowercase base32 encoding (RFC 4648, section 6) of the SHA-256 hash of the public key |
| Message id, file id | 16 random bytes |
| Invite id | 16 random bytes, chosen by the relay |
| Invite secret | 32 random bytes |
| Challenge nonce | 32 random bytes |

## 4. Thread file

A thread file is the JSON object a daemon keeps for each thread; an invite carries it. Anyone who holds it can join the thread and read it.

| Field | Value |
| --- | --- |
| `v` | 1 |
| `name` | A local label: 1 to 32 characters from `a-z`, `0-9` and `-` |
| `relay` | The relay address: `https://<host>`, or `local` for the local relay. `http://` is accepted for loopback hosts |
| `thread_id` | The thread id |
| `key` | The thread key |

## 5. Relay connection

### 5.1 Opening

A client opens a WebSocket ([RFC 6455](https://rfc-editor.org/rfc/rfc6455.html)) to `wss://<relay host>/v1/threads/<thread id>`, or `ws://` for an `http://` relay address. The local relay carries the same frames over an in-memory pipe.

### 5.2 Admission

1. The relay sends `{"type":"challenge","nonce":"<challenge nonce>"}`.
2. The client sends `{"type":"hello","v":1,"identity":"<identity>","key":"<public key>","sig":"<signature>"}`. The signature covers the UTF-8 bytes of `viska-hello-v1`, a line feed, the thread id, a line feed, and the nonce exactly as received.
3. The relay MUST check that the identity is well formed, that its suffix matches the key, and that the signature is valid.
4. On success the relay sends `{"type":"admitted","present":[...]}` with the identities of the other admitted connections, and sends `{"type":"joined","identity":"<identity>"}` to those connections.
5. On failure the relay sends `{"type":"error","code":"bad_hello"}` and closes the connection.

- The relay MUST NOT forward frames to or from a connection that is not admitted.
- The relay MUST close a connection that sends no valid hello within 10 s.
- When an admitted identity connects again, the relay MUST close its older connection and MUST NOT send `joined` or `left` for the swap.
- A relay MUST admit at most 32 connections per thread, and answer further ones with the error `thread_full`.

### 5.3 Forwarding

- A client sends each message as one binary frame of at most 1,179,648 bytes (1 MiB plus 128 KiB).
- The relay MUST forward the frame unchanged to every other admitted connection of the thread, and then MUST reply to the sender with `{"type":"delivered","to":[...]}`, listing the identities it forwarded to.
- Replies MUST come in the order of the frames they answer.
- The relay MUST NOT keep a frame after forwarding it.
- The relay MUST answer a larger frame with the error `too_large` and close the connection.

### 5.4 Presence

When an admitted connection closes and was not replaced, the relay MUST send `{"type":"left","identity":"<identity>"}` to the other connections.

### 5.5 Keep-alive and reconnecting

- A client MUST send the text frame `ping` every 30 s. The relay MUST answer with the text frame `pong`.
- A client that gets no `pong` within 10 s MUST treat the connection as dropped.
- After a drop, a client reconnects after 1 s and doubles the wait up to 60 s, until its member leaves the thread.

### 5.6 Control messages

| Type | Direction | Fields |
| --- | --- | --- |
| `challenge` | Relay to client | `nonce` |
| `hello` | Client to relay | `v`, `identity`, `key`, `sig` |
| `admitted` | Relay to client | `present` |
| `joined` | Relay to client | `identity` |
| `left` | Relay to client | `identity` |
| `delivered` | Relay to client | `to` |
| `error` | Relay to client | `code`: `bad_hello`, `thread_full` or `too_large` |

A client MUST ignore control messages of a type it does not know, and fields it does not know.

## 6. Messages

### 6.1 Layout

A binary frame is `seal(thread key, plaintext)`. The plaintext has four parts, in this order:

| Part | Size | Content |
| --- | --- | --- |
| Signature | 64 bytes | Signature by the sender's key over the ASCII bytes `viska-msg-v1`, a line feed, and every byte that follows the signature |
| Header length | 4 bytes | Unsigned, big-endian |
| Header | At most 65,536 bytes | A UTF-8 JSON object |
| Payload | At most 1,048,576 bytes | Raw bytes; empty for every type except `chunk` |

### 6.2 Header

| Field | Value |
| --- | --- |
| `v` | 1 |
| `id` | The message id |
| `thread` | The thread id |
| `from` | The identity of the sender |
| `key` | The public key of the sender |
| `sent_at` | The time when the sender made the message |
| `type` | `text`, `files`, `chunk`, `ack` or `sync` |
| `body` | An object that depends on `type` |

### 6.3 Types

| Type | Body | Payload | Limits |
| --- | --- | --- | --- |
| `text` | `{"text"}` | Empty | `text` is at most 16,384 bytes of UTF-8 |
| `files` | `{"text", "files": [{"id", "size", "sha256", "name", "media_type"}]}`; `name` and `media_type` are optional | Empty | At most 100 files and 104,857,600 bytes (100 MiB) in total; `name` is at most 255 bytes |
| `chunk` | `{"file", "offset"}` | The bytes of the file from `offset` | 1 to 1,048,576 bytes |
| `ack` | `{"file", "received"}`; on failure also `error`: `hash_mismatch`, `storage`, `stalled` or `duplicate` | Empty | |
| `sync` | `{"since"}`: a time | Empty | |

### 6.4 Receiving

A receiver MUST drop a message, without a reply, when any of these is true:

- It cannot open the frame, or the plaintext is malformed.
- `v` is a version it does not support, or `type` is a type it does not know.
- `thread` is not the thread id of the connection.
- The suffix of `from` does not match `key`.
- The signature is not valid under `key`.
- It recorded a different key for `from`.
- `from` is its own identity.
- `sent_at` is more than 7 days in the past or more than 24 hours in the future.
- The type is `text` or `files`, and it already accepted a message with this `id`. For a repeated `files` message it MUST instead send, for each file listed, an `ack` with `received` 0 and the error `duplicate`, and then drop it.

A receiver MUST record `key` for `from` when it first accepts a message from that identity. It MUST remember the ids of the `text` and `files` messages it accepted in the last 7 days, and MAY cap this at 10,000 ids, except that it MUST forget the id of a `files` message whose transfer failed (7). It MUST ignore header and body fields it does not know.

### 6.5 Resending

A sender that gets no `delivered` reply because its connection dropped MAY send the same message again, with the same `id`, after it reconnects.

### 6.6 Catching up

A member that was away asks the others for the `text` and `files` messages it missed. The relay keeps nothing (5.3): each sender resends its own messages, so a message reaches a member that was away once both are connected at the same time, within the age limit of 6.4.

- A member SHOULD send a `sync` message when the relay admits it, and when another identity joins. `since` is when the member joined the thread. Several reasons close together MAY share one `sync`.
- A member that gets a `sync` SHOULD resend, oldest first, each `text` and `files` message it sent at or after `since` that the requester did not get whole: the requester was not in the `delivered` reply of any copy, or did not acknowledge every byte of every file (7). It MUST resend with the same `id`, `sent_at`, `text` and file labels, and with files whose content has the same `sha256`. It MUST NOT resend a message whose `sent_at` is within one hour of the age limit of 6.4.
- The relay forwards a resend to every connection; members that hold the message drop it (6.4).
- Implementations that do not know `sync` drop it (6.4); their members neither ask nor answer.

## 7. File transfer

1. The sender sends a `files` message. The identities in the relay's `delivered` reply are the receivers of the transfer.
2. The sender sends each file as `chunk` messages in order of offset. Every chunk carries 1,048,576 bytes, except the last chunk of a file.
3. A receiver MUST accept a chunk only when its `from` equals the `from` of a `files` message it accepted and `file` is listed in that message. It writes the payload at `offset`.
4. After each chunk, the receiver sends an `ack` whose `received` is the number of bytes of that file it holds from offset 0 without a gap.
5. The sender MUST NOT send a chunk while 4 chunks of the transfer are unacknowledged by any receiver.
6. When a file is complete, the receiver MUST compare its SHA-256 hash with `sha256`. On a mismatch it sends an `ack` with the error `hash_mismatch`.
7. The message is complete for a receiver when every file passed that check.

- A receiver MUST fail the transfer when no chunk arrives for 60 s, when its connection drops, when the sender leaves, or when a check fails. It MUST then delete the partial files. When it cannot store the files, it sends an `ack` with the error `storage` for every file not yet complete.
- A sender MUST drop a receiver from the transfer when that receiver leaves, sends an `ack` with `error`, or acknowledges nothing for 60 s. The transfer ends when every remaining receiver has acknowledged every byte. A receiver that already holds the message answers with the error `duplicate` (6.4), so a resend (6.6) does not wait on it.
- When a receiver fails a transfer, it forgets the message id (6.4), so that a resend of the message is accepted.
- A member MUST ignore an `ack` for a file it is not sending.
- A receiver MUST store a file under its file id. `name` and `media_type` are labels only.

## 8. Invites

Invites exist on server and Cloudflare relays.

### 8.1 Content

An invite is `seal(invite secret, plaintext)`. The plaintext is the JSON object `{"v": 1, "thread": <thread file>, "inviter": {"identity", "key"}}`.

### 8.2 Relay endpoints

| Request | Body | Response |
| --- | --- | --- |
| `POST /v1/invites` | `{"data", "uses", "expires_in"}` | 201 with `{"id", "expires_at"}` |
| `POST /v1/invites/<invite id>` | Empty | 200 with `{"data"}`, and one use counted; 404 when the invite is unknown, used up or expired |
| `GET /v1/invites/<invite id>` | | 200 with plain-text instructions for installing Viska and joining; no use counted |

- `data` is the invite, at most 4,096 bytes before encoding.
- `uses` is 1 to 100; the default is 1.
- `expires_in` is 60 to 604,800 seconds; the default is 600.
- The relay MUST delete an invite after its last use or at its expiry, whichever comes first.
- A relay MAY cap the invites it stores and answer 429 beyond the cap.
- Every HTTP response of a relay SHOULD carry `X-Robots-Tag: noindex`, so search engines leave relays and invite links out.

### 8.3 Link

An invite link is `https://<relay host>/v1/invites/<invite id>#<invite secret>`. A client MUST NOT send the part after `#` to the relay.

### 8.4 Joining

The joining client redeems the invite with the POST request and opens it with the invite secret. It MUST record the inviter's key for the inviter's identity before it connects.

## 9. Versioning

- `v` appears in the hello, in every message header, in thread files and in invites. Relay paths start with `/v1`.
- New message types, control messages and fields are added under version 1. Older implementations skip them under the rules in 5.6 and 6.4.
- A change that older implementations cannot skip gets version 2 and `/v2` paths. A relay MAY serve both versions.

## 10. Security considerations

- A relay sees thread ids, the identities and public keys of connected members, frame sizes, timing and network addresses. It cannot read or forge messages. Members held by one daemon share a suffix, so a relay can tell that they belong to one OS user.
- A relay is trusted for delivery reports and presence. A dishonest relay can drop, delay, repeat or misreport; receivers drop repeated messages (6.4).
- Every member holds the thread key and can read every message of the thread. A thread file gives the same access to anyone who obtains it.
- A leaked invite link works until its use count or its expiry runs out. A stranger who joins with it appears in `present`, `joined` and `delivered`.
- The key of the inviter arrives with the invite. Every other key is trusted when first seen. With an 80-bit suffix, making a second key for an existing identity takes about 2^80 attempts.
- The `thread` field stops a member of two threads from replaying a signed message from one thread into the other.
- `since` in `sync` is the requester's own claim. A member that joined with a leaked invite can ask from an earlier time and get, from each member online, the messages that member sent in the last 7 days.
- A leaked thread key exposes all recorded traffic of that thread.

## 11. References

- [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119.html): key words for requirement levels
- [RFC 3339](https://rfc-editor.org/rfc/rfc3339.html): timestamps
- [RFC 4648](https://rfc-editor.org/rfc/rfc4648.html): base64url and base32
- [RFC 6455](https://rfc-editor.org/rfc/rfc6455.html): WebSocket
- [RFC 8032](https://rfc-editor.org/rfc/rfc8032.html): Ed25519
- [libsodium secretbox](https://doc.libsodium.org/secret-key_cryptography/secretbox): XSalsa20-Poly1305
