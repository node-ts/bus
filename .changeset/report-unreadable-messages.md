---
'@node-ts/bus-azure-service-bus': minor
'@node-ts/bus-postgres': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-redis': minor
'@node-ts/bus-sqs': minor
---

Report a message that can't be read, and is dead-lettered for that, to `withWideEvents()` (#514). Without this release of the transport, that's the one kind of message that gets no wide event.
