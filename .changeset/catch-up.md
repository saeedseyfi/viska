---
"@viska/protocol": minor
"@viska/daemon": minor
---

A member that was away catches up: when it connects, or sees another member join, it sends a `sync` message, and each member resends from its log the messages it sent that the returning member did not get, files included, for up to 7 days. Relays still store nothing. A receiver answers a repeated files message with the ack error `duplicate`, so a resend does not wait on members that already have it.
