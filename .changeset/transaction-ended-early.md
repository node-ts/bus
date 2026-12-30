---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': minor
---

The bus logs an error, which names the message, when a handler ends the outbox's Postgres transaction, such as with `commit` or an ORM's own `transaction()` (#380). Nothing fails that didn't before, but from 3.0 it will. [Using an ORM with the outbox](https://node-ts.github.io/bus/guide/outbox-orms#a-transaction-of-its-own) shows what to do for each library. Update both packages, or the error only has the message's id.

`Persistence.beginTransaction()` is given the name of the message, to use in logs.
