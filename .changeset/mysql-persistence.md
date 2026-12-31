---
'@node-ts/bus-mysql': minor
---

Store sagas, delayed messages, recurring messages and the transactional outbox in MySQL 8.4 or MariaDB 10.11, or a later version of either (#519). Handlers write their own data in the outbox's transaction with `mysqlTransaction(ctx)`. See [MySQL and MariaDB](https://node-ts.github.io/bus/persistence/mysql).
