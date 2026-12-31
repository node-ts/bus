---
'@node-ts/bus-mysql': minor
---

**Breaking:** a `begin`, `commit` or `rollback` that `mysqlTransaction(ctx)` refuses now fails the message even if the handler catches the error (#494). Until now the transaction went on, so a handler that caught the error of its own `rollback` had committed what it meant to undo. Nothing more runs in the transaction, nothing it wrote or sent is kept, and the message fails with `TransactionStatementRefused`. The same goes for the work of `bus.transaction()`. See [MIGRATING.md](https://github.com/node-ts/bus/blob/master/MIGRATING.md#changes-since-20).
