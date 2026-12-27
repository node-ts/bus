---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': patch
'@node-ts/bus-rabbitmq': patch
'@node-ts/bus-azure-service-bus': patch
---

Add `withSentMessages()`, which lists the messages a bus sends, so `bus provision` creates their topics or exchanges and allows the service to send them without message types for them. It takes message classes and `defineCommand`/`defineEvent` definitions, on receiving and send-only buses.

`bus provision` now warns about any bus, not only a send-only one, that has neither message types nor `withSentMessages()`, on a transport with a topic or exchange per message. Call it with no arguments if the bus sends nothing else. Such a transport sets the new optional `Transport.hasMessageTopics`, as the SQS, RabbitMQ and Azure Service Bus transports do. (#376)
