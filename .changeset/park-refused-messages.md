---
'@node-ts/bus-core': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-mongodb': minor
---

Park stored messages that can't be sent (#410). With `withDelayedDelivery({ parkAfterRefusals: 300 })`, the bus stops trying to send a delayed or outbox message once its transport has refused it that often, because its queue doesn't exist, it's too large or its address isn't one the transport sends to. The message is kept with its error, and an outage never parks one. List, replay and remove them with `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()`, or with `bus failed` from `@node-ts/bus-cli`.

It's off by default. On Postgres it needs a new column: set it, run `bus provision` with that configuration, and then start the service with it. `initialize()` fails if the column is missing, the persistence can't park messages, or the bus is send-only or has a receiver, so it never sends them. Buses on 2.0 can share the database.
