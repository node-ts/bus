---
'@node-ts/bus-postgres': patch
---

Fix lost Postgres connections ending the process (#370), such as in a restart or failover:

- `PostgresPersistence` and `PostgresTransport` log a warning when an idle connection of a pool they made is lost. A pool you pass in needs its own `error` listener.
- A connection lost while a `withOutbox()` transaction holds it, on any pool, is logged, and the message is retried.
