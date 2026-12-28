---
'@node-ts/bus-postgres': patch
'@node-ts/bus-redis': patch
---

`PostgresTransport` and `RedisTransport` now count deliveries whose lease ran out, because the process stopped or the handler took longer than `visibilityTimeoutMs`, in `abandonedDeliveries` instead of `failedAttempts`. So restarts no longer use up the attempts of the recoverability policy, and the bus dead-letters a message that never finishes after 10 of them (see `withAbandonedMessageLimit()`). `provision()` adds two columns to the Postgres messages table, so run it before you deploy: `initialize()` throws `ResourcesNotProvisioned` without them (#372).
