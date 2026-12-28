---
'@node-ts/bus-core': patch
---

Fix outbox edge cases (#280): a message sent after its handler resolved is dispatched, with a warning, instead of being lost, and workflows no longer fail when the transport's raw message can't be cloned.
