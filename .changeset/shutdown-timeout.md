---
'@node-ts/bus-core': minor
'@node-ts/bus-nestjs': minor
---

`withShutdownTimeout(25_000)` gives the bus a deadline to stop (#383). `stop()` and `dispose()` share it. Shortly before it's up, `ctx.signal` is aborted with `BusShuttingDown` so that handlers can stop, and their messages go back to the queue. Then the bus closes its connections, even if a handler hangs, and a handler that's still running can't save or send anything. Sends outside a handler after `stop()` reject with `SendTimedOutAtShutdown` instead of waiting for a broker or database that doesn't answer. A `transaction()` rejects with `ShutdownTimeoutPassed` if nothing of it was kept, or with `TransactionOutcomeUnknown` if it may have been. In NestJS that includes `beforeApplicationShutdown` and `onApplicationShutdown`, but not `onModuleDestroy`.

There's no limit unless you set one. Set it 5 seconds below what your platform gives the process, which is 30 seconds by default on Kubernetes and Amazon ECS.
