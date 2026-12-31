---
'@node-ts/bus-test': patch
---

`transportLeaseTests` checks that a handler that outlasts its lease and then fails neither dead-letters nor retries a message that was delivered again (#531).
