---
'@node-ts/bus-cli': minor
---

`bus failed` lists, replays and removes dead letters with `--source dead-letters`, on RabbitMQ, SQS, Redis and PostgreSQL. A replay puts a dead letter back in the queue of the service it failed in, and those of other services in the same queue are left alone. It needs the versions of `@node-ts/bus-core` and the transport that have `bus.listDeadLetters()`
