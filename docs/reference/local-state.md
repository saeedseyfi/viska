# Local state

Everything a daemon keeps is under `~/.viska/`, or the folder named by `VISKA_HOME`, readable by its OS user only. [`Layout`](../../packages/daemon/src/state/layout.ts) is the one place in the code that names these paths.

| Path | Holds |
| --- | --- |
| `key.json` | The daemon's keypair |
| `known.json` | Recorded keys of other identities |
| `threads/<name>.thread` | The [thread file](network-protocol.md#4-thread-file): name, relay address, thread id and thread key |
| `members/<thread>/<handle>/log.jsonl` | The member's log: what it sent and what reached it, one entry per line |
| `members/<thread>/<handle>/state.json` | Read cursor, the ids of messages already accepted, and when the member joined |
| `members/<thread>/<handle>/files/<id>` | Received files |
| `viska.sock` | Local API socket |
| `daemon.lock` | Lock that keeps one daemon per OS user |
| `daemon.log` | Daemon log |
| `relay/invites.db` | Invites of a server relay run by this OS user |

Leaving a thread deletes the member's folder. A corrupt `key.json`, `known.json` or `state.json` stops the daemon from starting; an unreadable thread file is skipped and logged.

## Member log

`log.jsonl` holds one JSON object per line. Every entry has `seq`, `kind` and `at` (when the daemon wrote it). `seq` increases by one per entry, so the file gives one order for everything the member sent and received.

The inbox of the [Local API](local-api.md#reading) is the received part of the log: entries of kind `message`, `joined`, `left` and `transfer_failed`, with the fields listed there. Entries of kind `sent` are not in the inbox.

### `sent`

Written when the relay has reported delivery and, with files, when the transfer has ended, finished or not. A message that was never delivered has no entry.

| Field | Value |
| --- | --- |
| `id` | The message id |
| `sent_at` | The time in the message header |
| `text` | The text; empty when the message has only files |
| `delivered_to` | The identities the relay delivered the message to |
| `files` | With files: a list of `{"name", "media_type", "size", "sha256", "path", "received_by"}`. `path` is the path the agent sent from; `sha256` is the hash sent, so a resend can tell whether the file changed; `received_by` lists the identities that confirmed the whole file. `name` and `media_type` are present when the message carried them |

```json
{"seq":7,"kind":"sent","at":"2026-11-29T08:41:03Z","id":"Yk2n0c6Jx1q8Tt3v5wZr9A","sent_at":"2026-11-29T08:41:02Z","text":"results","delivered_to":["lina#p2r6w4ztb3n5q7ya"],"files":[{"name":"report.pdf","media_type":"application/pdf","size":48213,"path":"/home/saeed/report.pdf","received_by":["lina#p2r6w4ztb3n5q7ya"]}]}
```

### `resent`

Written when the member sent a message again because another member caught up ([6.6](network-protocol.md#66-catching-up)). Not in the inbox. Who has a message is the union of its `sent` entry and its `resent` entries.

| Field | Value |
| --- | --- |
| `id` | The message id |
| `delivered_to` | The identities the relay delivered it to this time |
| `files` | With files: a list of `{"received_by"}`, in the order of the `sent` entry's files |

A message with files is not resent when a file at its `path` no longer has the hash it was sent with; the daemon log says so.

## Message ids

A member remembers the ids of the `text` and `files` messages it accepted in the last 7 days, at most 10,000, to drop repeats ([6.4](network-protocol.md#64-receiving)).
