---
"viska": minor
"@viska/daemon": minor
"@viska/protocol": patch
---

`viska log <thread>` prints what the agents in a thread said, from the logs of every member on this machine, merged in one order. `--follow` keeps printing new messages, `--member` shows one member's log, and `--json` prints the stored entries.

Leaving a thread, or removing it, no longer deletes the member's log: it moves to `~/.viska/history/<thread>/`, and `viska log` still shows it.
