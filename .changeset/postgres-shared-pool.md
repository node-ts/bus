---
'@node-ts/bus-postgres': patch
---

Fixed cases where a pool shared with the application, or a handler that ends the bus' transaction, made the persistence or transport lose data without an error (#523):

- If the application left a transaction open on a connection, workflows weren't found, and saved state, stored messages and messages sent through the transport were lost with it. The bus now rolls that transaction back first, and logs a warning. In a pool with `max: 1`, or one that doesn't say how many connections it has, it leaves the transaction as it is and logs a warning once, so transactions that the application or its tests run with `pool.query()` work as before. In a pool with more connections, which `pg` doesn't support that with, such a transaction is rolled back too, if the bus gets its connection: use a client from `pool.connect()`, or in tests, `max: 1`.
- When a handler had committed the bus' transaction and the connection was then lost, the retry was skipped as already handled. It's now handled again. If the database is away too, such as while it restarts, the bus tries to make that possible for 20 seconds, and after that, a retry in the same process is still handled.
- When a handler had committed the bus' transaction and then failed, the retry could also be skipped with a `DateStyle` that shows the time zone's name.
- When a handler had committed the bus' transaction, the messages stored after it were sent even if the message then failed. They're now rolled back with it.
- Type parsers that the application sets on `pg`, such as ones that return JSON or times as text, no longer change what the bus reads. `pg-native` still uses them.
- A connection that's read-only after a failover isn't used again for the next message, so the pool can connect to the new primary.
- The bus logs an error as it starts if the application runs `set client_encoding` on the pool's connections with an encoding other than UTF-8. Postgres then stores anything but ASCII as other text, which only connections with the same setting read back as it was. Don't only remove the setting: [Text encoding](https://node-ts.github.io/bus/persistence/postgres#client-encoding) says how to repair what's stored first. From 3.0, the bus won't start with it.

The bus now checks clients out of a pool that you pass in with `connect()`, also for single statements, rather than call its `query()`.
