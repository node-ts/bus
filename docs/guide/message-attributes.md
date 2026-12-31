---
title: Message attributes
description: Send metadata with a message, such as a tenant id or a correlation id, and have it follow every message that comes from it.
---

# Message attributes

Attributes are metadata sent alongside a message, separately from its body. Use them for technical concerns, such as who or what sent a message, rather than for the data the message is about. This page covers setting and reading them, the ones that follow a whole flow of messages, and what happens when a broker refuses one.

Handlers receive them as their second argument, a `MessageAttributes` with these parts:

| Part                                                             | What it holds                                                                                              | Set by                                                                                                 | Copied to the messages that the handler sends |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| [`attributes`](#attributes)                                      | Values for the receiver of this message                                                                    | You                                                                                                    | No                                            |
| [`stickyAttributes`](#sticky-attributes)                         | Values for every message in the flow                                                                       | You                                                                                                    | Yes                                           |
| [`correlationId`](#correlation-id)                               | An id that relates messages to each other                                                                  | You, or else the bus                                                                                   | Yes                                           |
| [`messageId`](/guide/message-attributes/message-id) and `sentAt` | The message's own id, and when it was sent. They stay the same across retries and in the dead letter queue | The bus                                                                                                | No                                            |
| [`replyTo`](/guide/workflows/request-reply#the-return-address)   | The address of the sender's queue, such as its name or, on SQS, its URL. `ctx.reply()` sends to it         | The bus, unless it's send-only or a [scheduler](/guide/delayed-delivery#running-a-dedicated-scheduler) | No                                            |

Values can be strings, numbers or booleans. In a handler, `attributes` and `stickyAttributes` are always objects, even when the sender didn't set any, so read them without `?.`.

## Attributes

Set values for the receiver with `attributes` when you send or publish:

<<< @/snippets/attributes.ts#send

To type them in the handler, give their type as the second type argument of `handlerFor`, after the message type:

<<< @/snippets/attributes.ts#handle

They aren't validated when a message is received, so the type is a promise that the sender has to keep.

## Sticky attributes

Use sticky attributes for context that the whole flow needs, such as a tenant id or the user that started it. They're copied to every message sent or published while the message is handled, and from those to the next. Set them with `stickyAttributes`:

<<< @/snippets/sticky-attributes.ts#send

Type them with the second type parameter of `MessageAttributes`:

<<< @/snippets/sticky-attributes.ts#handle

A handler can override one for a single send, by passing its own value, or `undefined` to leave it out, in `stickyAttributes`. [Workflows](/guide/workflows) use a sticky attribute of their own, to route replies back to the workflow that sent a command.

Keep them few and small, since every message carries them, with names of letters, digits, `-` and `_`, which every broker accepts.

## Correlation id

A correlation id relates the messages of one flow to each other, so that every log written for one request can carry the same id. It follows the flow as sticky attributes do:

<<< @/snippets/correlation-id.ts

Here, a `ChargeCreditCard` command is sent with the correlation id `cd091b26-f0e6-43fb-9962-c06786948e26`. Its handler publishes `CreditCardCharged`, which gets the same one, and so does anything sent while handling that.

A message sent outside a handler without a correlation id gets a new one. Handlers can also read it from their context, as `ctx.correlationId`. [Middleware](/guide/middleware#adding-context-to-logs) can add it to every log.

## Attributes the broker refuses

A message's sticky attributes are set by whoever sent it, or sent a message before it, so a service passes on attributes it didn't choose. They count towards the broker's limits on every message, along with the attributes of that message, and a request can arrive with some that the service can't send on. Another platform can put a request straight on an SQS queue with a name SNS doesn't allow, for example.

The [Amazon SQS](/transports/amazon-sqs#limits), [RabbitMQ](/transports/rabbitmq#when-a-message-is-refused), [Azure Service Bus](/transports/azure-service-bus#size), [Google Cloud Pub/Sub](/transports/google-pubsub#limits), [NATS](/transports/nats#message-attributes) and [Postgres](/transports/postgres#message-attributes) transports check each message before it's sent or stored. If the broker would refuse it, the error is `MessageNotSendable`, which names the message and the attribute:

- **In a handler**, `send()`, `publish()` and `ctx.reply()` don't reject. The rest of the handler runs, and then the message being handled fails with the error. The [recoverability policy](/guide/recoverability) retries it and then moves it to the dead letter queue. Nothing the handlers sent goes out, and no workflow state is saved. The sender of a message can cause this error, but a send made while the handler runs can't end the process with it, even if it isn't awaited.
- **In the work of [`bus.transaction()`](/guide/outbox)**, `bus.transaction()` rejects with the error once the work has finished, and rolls back.
- **Anywhere else**, `send()` and `publish()` reject with it. That includes incoming middleware, and a timer or other work that carries on after the handler has finished.

::: warning Await sends made outside a handler
A rejection that nothing handles ends a Node.js process. Outside a handler, await each send or handle its error, including one with `deliverAfter` or `deliverAt`. Otherwise one request with an attribute the broker refuses can stop the service.
:::

So a handler can't catch the error and send something else instead. It can't catch the broker's own errors either, since its messages are sent once it has finished. If a handler sends attributes or data that may be too large, check them before sending.

To fix it, change the attribute where it's set, which is often in the service that sent the first message, or override it in the handler as [above](#sticky-attributes).

## See also

- [Message ids and idempotent handlers](/guide/message-attributes/message-id)
- [Finding a message's workflow](/guide/workflows/handling), for how workflows use a sticky attribute
- [`MessageAttributes`](/api/bus-messages/interfaces/MessageAttributes) in the API reference
