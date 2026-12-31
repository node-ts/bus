---
'@node-ts/bus-postgres': minor
---

**Breaking:** a handler can no longer end the transaction of `withOutbox()` (#494). Until now the bus only logged an error, and what the handler had written stayed if the message then failed.

- `postgresTransaction(ctx)` refuses `begin`, `start transaction`, `commit`, `end`, `rollback`, `abort` and `prepare transaction` with `TransactionStatementRefused`, before they run, and so an ORM's own `transaction()`, such as Drizzle's or Kysely's. The message fails, and nothing it wrote is kept. Take that transaction out: everything a handler writes is in the bus' transaction already. Savepoints still work.
- If a statement that couldn't be refused ends the transaction, nothing more runs in it. The message fails with `TransactionEndedEarly` and is retried.

The same goes for the work of `bus.transaction()`, and for `postgresTestTransaction()`. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md#changes-since-20).
