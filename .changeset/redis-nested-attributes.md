---
'@node-ts/bus-redis': patch
---

A message whose attributes or headers are nested thousands of levels deep, which only a sender that writes to the stream itself can add, is now retried and dead-lettered like any other. Writing them again threw `Maximum call stack size exceeded`, so the message was handled again each time its visibility timeout ended. A retried or dead-lettered message now keeps the text of its `attributes` and `headers` fields exactly as it was received (#414).
