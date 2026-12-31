---
'@node-ts/bus-test': minor
---

`transportLeaseTests` checks that a handler that outlasts its lease and then fails neither dead-letters nor retries a message that was delivered again (#531). For a transport without `deadLetters`, pass `{ listsDeadLetters: false }` as the last argument, which skips the check of the dead letter.
