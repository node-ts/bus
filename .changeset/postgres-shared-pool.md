---
'@node-ts/bus-postgres': patch
---

Fixed cases where a pool shared with the application, or a handler that ends the bus' transaction, made the persistence or transport lose data without an error (#523):

- If the application left a transaction open on a connection, workflows weren't found, and saved state, stored messages and messages sent through the transport were lost with it. The bus now rolls that transaction back first, and logs a warning.
- When a handler had committed the bus' transaction and the connection was then lost, the retry was skipped as already handled. It's now handled again.
- When a handler had committed the bus' transaction, the messages stored after it were sent even if the message then failed. They're now rolled back with it.
- Type parsers that the application sets on `pg`, such as ones that return JSON or times as text, no longer change what the bus reads.
- A connection that's read-only after a failover isn't used again for the next message, so the pool can connect to the new primary.
- `initialize()` throws `DatabaseSettingNotSupported` if the application runs `set client_encoding` on the pool's connections with an encoding other than UTF-8. Postgres stored anything but ASCII as other text. [Settings of a shared pool](https://node-ts.github.io/bus/persistence/postgres#session-settings) says how to repair it.

The bus now checks clients out of a pool that you pass in with `connect()`, also for single statements, rather than call its `query()`.
