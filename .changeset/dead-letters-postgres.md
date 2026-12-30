---
'@node-ts/bus-postgres': minor
---

`PostgresTransport` can list, replay and remove its dead letters, with `bus failed --source dead-letters` or the bus. Its role then also needs `SELECT` and `DELETE` on `transport_dead_letters`.
