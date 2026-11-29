---
"@viska/daemon": patch
---

Received files are stored under their sender, at `files/<sender identity>/<file id>`, and a files message whose file id is already stored or still arriving is refused. A member could otherwise replace or delete a file another member sent by reusing its id.
