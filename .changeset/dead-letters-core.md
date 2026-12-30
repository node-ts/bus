---
'@node-ts/bus-core': minor
'@node-ts/bus-test': minor
---

`bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` act on the dead letters of a service, without a script for each broker. Several services can share a dead letter queue: those of others are only counted. A transport of your own supports them with `readDeadLetters()`, `replayDeadLetter()` and `removeDeadLetter()`, and `deadLetterTests` checks it.
