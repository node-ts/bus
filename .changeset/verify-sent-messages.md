---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-azure-service-bus': minor
---

Refuse to start when the topic or exchange of a message the bus sends doesn't exist, with `withResourceVerification({ sentMessages: true })` (#483). `initialize()` then throws a `ResourcesNotProvisioned` that names each one that's missing, rather than each send failing later. It covers the messages in `withSentMessages()` and the bus' message types, and works on a send-only bus.

It's off by default, since a service may run today with a missing topic that it never sends to. On SQS it needs the `sns:GetTopicAttributes` permission, which the policy that `bus provision --permissions` prints includes once it's on. When the service isn't allowed to check a topic, `initialize()` throws `SqsTopicCheckRefused`, `RabbitMqResourceCheckRefused` or `AzureServiceBusTopicCheckRefused` instead. A custom transport with `hasMessageTopics` supports it by implementing `findMissingMessageTopics()`.
