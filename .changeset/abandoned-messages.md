---
'@node-ts/bus-core': minor
'@node-ts/bus-test': minor
---

A message that keeps stopping the process that handles it, or that always outlasts the time the transport gives it, is now moved to the dead letter queue instead of being delivered again without end (#372). After 10 deliveries in a row that ended without the message being settled, the next one dead-letters it, without running middleware or handlers, with a `MessageAbandoned` in its failure. Set how many with `withAbandonedMessageLimit()`. Failures that the bus catches are still only counted by the recoverability policy.

`RabbitMqTransport`, `PostgresTransport` and `RedisTransport` count those deliveries. A transport reports them in the new optional `TransportMessage.abandonedDeliveries`, and implements the new optional `Transport.setAside()`, so that messages that were being handled beside such a message aren't dead-lettered with it. `transportCrashTests` in `@node-ts/bus-test` tests both, as does `transportConnectionTests` with `countsAbandonedDeliveries`.
