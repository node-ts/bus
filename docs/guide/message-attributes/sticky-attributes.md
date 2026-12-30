---
title: Sticky attributes
description: Attributes that are copied to every message sent while handling a message, and to the messages after them.
---

# Sticky attributes

Sticky attributes are like [attributes](/guide/message-attributes/attributes), except that they're copied to every message sent or published while the message is handled, and from those to the next, all the way down the flow. This page shows how to send and read them.

Use them for context that the whole flow needs, such as a tenant id or the user that started it. Set them with `stickyAttributes`:

<<< @/snippets/sticky-attributes.ts#send

Handlers receive them in the `stickyAttributes` of their second argument. Type them with the second type parameter of `MessageAttributes`:

<<< @/snippets/sticky-attributes.ts#handle

[Workflows](/guide/workflows) use a sticky attribute to route replies back to the workflow that sent a command.

## Attributes the broker refuses

A message's sticky attributes are set by whoever sent it, or sent a message before it, so a service passes on attributes it didn't choose. They count towards the broker's limits on every message, along with the attributes of that message, and a request can arrive with some that the service can't send on. Another platform can put a request straight on an SQS queue with a name SNS doesn't allow, for example.

The [Amazon SQS](/transports/amazon-sqs#limits), [RabbitMQ](/transports/rabbitmq#when-a-message-is-refused), [Azure Service Bus](/transports/azure-service-bus#size) and [Postgres](/transports/postgres#message-attributes) transports check each message before it's sent or stored. If the broker would refuse it, the error is `MessageNotSendable`, which names the message and the attribute:

- **In a handler**, `send()`, `publish()` and `ctx.reply()` don't reject. The rest of the handler runs, and then the message being handled fails with the error. The [recoverability policy](/guide/recoverability) retries it and then moves it to the dead letter queue. Nothing the handlers sent goes out, and no workflow state is saved. The sender of a message can cause this error, but a send made while the handler runs can't end the process with it, even if it isn't awaited.
- **In the work of [`bus.transaction()`](/guide/outbox)**, `bus.transaction()` rejects with the error once the work has finished, and rolls back.
- **Anywhere else**, `send()` and `publish()` reject with it. That includes incoming middleware, and a timer or other work that carries on after the handler has finished.

::: warning Await sends made outside a handler
A rejection that nothing handles ends a Node.js process. Outside a handler, await each send or handle its error, including one with `deliverAfter` or `deliverAt`. Otherwise one request with an attribute the broker refuses can stop the service.
:::

So a handler can't catch the error and send something else instead. It can't catch the broker's own errors either, since its messages are sent once it has finished. If a handler sends attributes or data that may be too large, check them before sending.

To fix it, change the attribute where it's set, which is often in the service that sent the first message. A handler can also override one for a single send, by passing its own value, or `undefined` to leave it out, in `stickyAttributes`.

Keep sticky attributes few and small, with names of letters, digits, `-` and `_`, which every broker accepts.

## See also

- [Correlation id](/guide/message-attributes/correlation-id), which propagates the same way
- [Finding a message's workflow](/guide/workflows/handling) in workflows
