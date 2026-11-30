---
"@viska/daemon": minor
"@viska/protocol": minor
---

Received files are stored under their sender, at `files/<sender identity>/<file id>`, and a files message whose file id that sender already used is refused. A member could otherwise replace or delete a file another member sent by reusing its id. The refusing receiver acknowledges each reused file with the new ack error `id_in_use` and records a `transfer_failed` item with that reason. Older daemons ignore the unknown error and drop the receiver when it stalls, as before.
