---
'@node-ts/bus-postgres': minor
---

`postgresTransaction(ctx).query` throws `TransactionOwnedByBus` for a statement that would begin or end the transaction, such as `begin`, `commit` or `rollback` (#380). An ORM's own `transaction()` sends them. Before, `commit` kept what the handler had written so far, so a failure after it couldn't be rolled back and its messages were lost, and nothing reported it. If a handler fails with this error after upgrading, it had that fault: [Using an ORM with the outbox](https://node-ts.github.io/bus/guide/outbox-orms) shows what to do for each library. Savepoints still run.
