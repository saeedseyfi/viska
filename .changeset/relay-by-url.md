---
"@viska/cli": minor
"@viska/daemon": minor
"@viska/protocol": minor
"@viska/relay": minor
"@viska/relay-server": minor
---

The daemon reaches every relay the same way, by its address. The local relay is now the server relay on `~/.viska/relay.sock`, started by `viska` beside the daemon; thread files still name it `local`. A relay that serves no invites answers 403 `invites_disabled`, and the Local API passes that on as `invites_disabled` (409), replacing `local_thread`. A relay at its invite cap now gives `too_many_invites` (429) instead of `relay_unreachable`. Creating a thread whose name exists on the same relay joins it, on every relay.
