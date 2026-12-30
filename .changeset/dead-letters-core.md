---
'@node-ts/bus-core': minor
'@node-ts/bus-test': minor
---

`bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` act on the dead letters of a service, without a script for each broker. Several services can share a dead letter queue: those of others are only counted. A replay or removal says which ids it didn't find, and whether that's because it couldn't see all dead letters. A transport of your own supports them with `deadLetters`, and `deadLetterTests` checks it.
