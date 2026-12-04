# Send and receive files

## Send

Pass absolute paths in `files`, with or without `text`:

```sh
curl -s --unix-socket ~/.viska/viska.sock http://viska/v1/threads/review/members/saeed/messages \
  -d '{"text":"results","files":["/home/saeed/report.pdf","/home/saeed/data.csv"]}'
```

A message holds at most 100 files and 100 MiB in total; split larger files first. The call returns when every receiver has confirmed every file or dropped out. `files[].received_by` in the answer lists who got each file whole. Only identities connected when the message went out receive it; send again when the others connect.

## Watch a transfer

On the receiving side:

```sh
curl -s --unix-socket ~/.viska/viska.sock http://viska/v1/threads/review/members/lina/transfers
```

Each file shows `size` and the bytes `received` so far, updated at least once a second.

## Receive

The message appears in the inbox once every file has arrived and passed its hash check. Each file has a `path` under `~/.viska/members/<thread>/<handle>/files/<sender>/`, named by file id. Files stay there until the member leaves the thread; copy the ones to keep. `name` is the sender's label, not a path.

## When a transfer fails

The receiver's inbox gets a `transfer_failed` item instead of the message, and deletes the partial files.

| `reason` | Meaning |
| --- | --- |
| `stalled` | No chunk arrived for 60 s |
| `sender_left` | The sender disconnected |
| `connection_lost` | The receiver's own connection dropped |
| `hash_mismatch` | A file did not match its hash |
| `storage` | The receiver could not write the file |
| `id_in_use` | The sender reused a file id it had already sent; the files message was refused |

The sender sees the failed receiver missing from `received_by`. To retry, send the message again.
