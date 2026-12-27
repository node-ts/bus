---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-azure-service-bus': minor
'@node-ts/bus-test': minor
'@node-ts/bus-nestjs': patch
'@node-ts/bus-redis': patch
'@node-ts/bus-postgres': patch
---

Refuse a message the broker would never accept before it's stored or sent (#409). A handler's messages copy the sticky attributes and correlation id of the request, which its sender chose. If the broker couldn't hold them, `withOutbox()` committed messages that failed on every send, and enough of them paused the sending of delayed messages.

- `send()`, `publish()` and `ctx.reply()` reject with the new `MessageNotSendable`, which names the message, the attribute and the fix. The request then fails, and the recoverability policy retries and dead-letters it.
- `Transport` has a new optional `assertSendable({ message, attributes, headers, destination })`, where a transport throws `MessageNotSendable`, or `TransportHeaderReserved` for a reserved header.
- The SQS transport checks the names, values and size that SNS allows, RabbitMQ the size of the headers and properties, and Azure Service Bus the types and size of the properties. `AzureServiceBusMessageTooLarge` is now a `MessageNotSendable`.
- A stored message that fails with `MessageNotSendable` when it's sent is kept and tried again later, and doesn't pause the sending of others.
- A `send()`, `publish()` or `reply()` that a handler doesn't await no longer ends the process when it's rejected. It fails the message being handled, or the `bus.transaction()`, or is logged if that has already finished.
- `transportTests` takes optional `attributeLimits`: sticky attributes the transport must accept and refuse.

**Breaking:** the SQS transport refuses messages over 256 KiB with their attributes, which is what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the new `maxMessageSize` option to match.
