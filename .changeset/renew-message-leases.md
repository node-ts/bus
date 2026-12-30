---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-redis': minor
'@node-ts/bus-test': minor
---

A message is no longer delivered again while a slow handler is still working on it (#383). On SQS, PostgreSQL and Redis, the bus renews its visibility timeout every third of it while it's being handled, for up to 5 minutes. Change that with `withMaxLeaseRenewal()`, where `0` turns it off. `ctx.signal` is aborted when the message can't be held any longer. Update the transport and `@node-ts/bus-core` together: an older one of either renews nothing.

What changes when you upgrade:

- **A handler that never finishes is tried again later.** With the default timeout of 30 seconds, its first retry comes after about 5.5 minutes instead of 30 seconds, and it's dead-lettered after about 55 minutes instead of 5 (on SQS, about 80 instead of 8). Give the calls it makes a timeout, or lower `withMaxLeaseRenewal()`.
- **On SQS, the service needs `sqs:GetQueueAttributes` on its queue.** Without it, the bus logs a warning and renews nothing, as before. `bus provision --dry-run --permissions` prints the policy. The bus reads the queue's own visibility timeout with it, also when you raise that while the service runs. Restart the service after you lower it.
- **On PostgreSQL, a pool that you share with the transport** needs more connections than the bus' concurrency, or there's none left to renew with.

A custom transport can implement `leaseMs` and `renewLease()`, and check them with `transportLeaseTests()` from `@node-ts/bus-test`. Without them it works as it did.
