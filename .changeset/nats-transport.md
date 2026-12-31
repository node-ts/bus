---
'@node-ts/bus-nats': minor
---

A transport for NATS JetStream, on NATS 2.12.4 or later (#349). Each service has a durable consumer for the messages it handles. NATS holds back retries until they're due, and keeps dead letters until you replay or remove them with `bus failed`. `bus provision`, `bus prune` and `bus.health()` work with it. See https://node-ts.github.io/bus/transports/nats.
