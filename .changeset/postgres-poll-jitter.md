---
'@node-ts/bus-postgres': patch
---

`PostgresTransport` varies the wait before each poll by up to half of `pollIntervalMs`. With a fixed interval, instances sharing a queue always polled in the same order, so one could take every retry of a message just before another would. During a rolling deployment, an old instance could keep a message it has no handler for until it was dead-lettered, while a new one was running (#371).
