---
'@node-ts/bus-core': minor
'@node-ts/bus-sqs': minor
'@node-ts/bus-rabbitmq': minor
'@node-ts/bus-azure-service-bus': minor
'@node-ts/bus-test': minor
'@node-ts/bus-redis': patch
'@node-ts/bus-postgres': patch
---

Refuse a message the broker would never accept before it's stored or sent (#409). A handler's messages copy the sticky attributes and correlation id of the request, which its sender chose. If the broker couldn't hold them, `withOutbox()` committed messages that failed on every send, and enough of them paused the sending of delayed messages.

- `send()` and `publish()` reject with the new `MessageNotSendable`, which names the message, the attribute and the fix. In a handler, `send()`, `publish()` and `ctx.reply()` don't reject with it. The message being handled fails with it once the handlers finish, and the recoverability policy retries and dead-letters it. `bus.transaction()` rejects with it once its work finishes, and rolls back.
- Middleware can do other work between calling `next()` and awaiting it without a rejection ending the process. If it never awaits `next()`, the bus does, so an error still fails the message or the send.
- In a handler, `ctx.reply()` to a missing or invalid return address does the same with `ReturnAddressMissing` and `ReturnAddressInvalid`, rather than rejecting. Whoever sent the request chose the address, and a rejection that nothing awaits ends the process.
- `Transport` has a new optional `assertSendable({ message, attributes, headers, destination })`, where a transport throws `MessageNotSendable`, or `TransportHeaderReserved` for a reserved header.
- The SQS transport checks the names, values and size that SNS allows, RabbitMQ the size of the headers and properties, and Azure Service Bus the types and size of the properties. `AzureServiceBusMessageTooLarge` is now a `MessageNotSendable`.
- A stored message that fails with `MessageNotSendable` when it's sent is kept and tried again later, and doesn't pause the sending of others.
- The Azure Service Bus transport shortens a failure that's too large to dead-letter a message with. Before, a long error in a language such as Chinese could leave the message on the queue, handled again and again.
- `transportTests` takes optional `attributeLimits`: sticky attributes the transport must accept and refuse, on replies too.

**Breaking:** the SQS transport refuses messages over 256 KiB with their attributes, which is what SNS accepts by default. If you've raised the `MaximumMessageSize` of your topics, set the new `maxMessageSize` option to match.
