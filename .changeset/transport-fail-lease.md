---
'@node-ts/bus-core': patch
---

The documentation of `Transport.fail()` and `returnMessage()` says what to do with a message whose lease has ended: leave it as it is, and let the next delivery decide (#531).
