---
'@node-ts/bus-core': minor
---

The context of `bus.transaction()` has `failTransaction()`, which rolls the transaction back even if its work resolves. `bus.transaction()` then rejects with `TransactionRolledBack`, and a message whose handler called it is retried. A library can use it so that nobody commits half of its work by catching its error (#521).
