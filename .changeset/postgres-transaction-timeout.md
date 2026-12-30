---
'@node-ts/bus-postgres': minor
---

`PostgresPersistence` supports [recurring messages](https://node-ts.github.io/bus/guide/recurring-messages) (#385). Postgres ends the transaction that sends one if the process hangs for 10 seconds, so that another instance can send it. That needs Postgres 9.6 or later. Other transactions have no such limit, as before.
