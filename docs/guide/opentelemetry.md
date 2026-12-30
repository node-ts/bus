---
title: OpenTelemetry
description: Trace messages across services and record messaging metrics with OpenTelemetry, using @node-ts/bus-opentelemetry.
---

# OpenTelemetry

`@node-ts/bus-opentelemetry` traces each message from the service that sends it to every handler that handles it, and records how many messages are sent, handled and failed, and how long they take. It's [middleware](/guide/middleware) that you add to the bus, and it works with any transport. This page covers adding it, the spans and metrics it records, and its options. If you don't use OpenTelemetry, or mostly query logs, see [which one you need](/guide/wide-events#which-one-do-i-need).

<PackageBadge pkg="bus-opentelemetry" />

## Installation

Its only dependency is `@opentelemetry/api`, so it uses the OpenTelemetry SDK and exporters you've already set up.

::: code-group

```sh [npm]
npm i @node-ts/bus-opentelemetry @opentelemetry/api @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-opentelemetry @opentelemetry/api @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-opentelemetry @opentelemetry/api @node-ts/bus-core
```

:::

## Adding it to a bus

Pass `openTelemetry()` to `withMiddleware()`. Call it once for each bus, since it keeps track of the messages its bus' handlers send.

<<< @/snippets/opentelemetry.ts

Set up the OpenTelemetry SDK, such as `NodeSDK` from `@opentelemetry/sdk-node`, and start it before the bus handles its first message. See [getting started with OpenTelemetry in Node.js](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/). The SDK registers the tracer and meter providers, the W3C trace context propagator, and the context manager that carries the active span through `await`. Without that context manager, a service's spans don't nest under each other.

::: warning Zero-code instrumentation and `SIGTERM`
`@opentelemetry/auto-instrumentations-node/register` listens for `SIGTERM`, so the bus [only stops](/getting-started/shutting-down#shutting-down-yourself) when it arrives, and its connections keep the process running. Call `bus.dispose()` from a `SIGTERM` listener of your own. `NodeSDK` doesn't listen for signals.
:::

`messagingSystem` and `endpointName` set the `messaging.system` and `messaging.destination.name` of spans and metrics. Use the [value the conventions give your broker](https://opentelemetry.io/docs/specs/semconv/registry/attributes/messaging/#messaging-system), such as `rabbitmq` or `aws_sqs`.

## Spans

Each message gets a span where it's sent, and spans where it's handled:

| Span                                | Kind     | When                                                                    |
| ----------------------------------- | -------- | ----------------------------------------------------------------------- |
| `send <$name>` or `publish <$name>` | PRODUCER | Each `send()` or `publish()`, as a child of the span active at the time |
| `reply <$name>`                     | PRODUCER | Each `ctx.reply()`, as a child of the handler span                      |
| `process <$name>`                   | CONSUMER | Each message received, as a child of the span that sent it              |
| The handler's or workflow's name    | INTERNAL | Each handler or workflow handler called for the message                 |

A handler's sends are children of its span, so a trace follows a message through every service it causes work in. A message that fails and is retried gets a new process span for each attempt, all children of the same send span. A message from outside the bus, with no trace context, starts a new trace.

A send span ends when the message reaches the transport. A message sent from a handler is buffered until every handler of the message resolves, so its span covers that wait as well. With the [transactional outbox](/guide/outbox), the send span ends when the message's transaction is committed, and the message is sent to the broker after that: spans the broker client starts are children of an ended span, and a send that fails after the commit doesn't show on the send span, since the message is kept and sent again from the persistence. The transport is called with the send span active, so spans that an instrumented broker client starts, such as the AWS SDK's or amqplib's, are its children. A message that's never sent, because a handler of the message failed or called `failMessage()` or `returnMessage()`, or a middleware dropped it, gets a `node_ts_bus.dropped.reason` attribute and no error status, since the send didn't fail. The handler's span has the error. A send that a middleware or a reserved header rejected, or that the [transport refused](/guide/message-attributes#attributes-the-broker-refuses), is dropped as `rejected`: its span records that error, with an error status and `error.type`, but it isn't counted as sent.

A message sent with [`deliverAfter` or `deliverAt`](/guide/delayed-delivery) is stored to send later. Its span ends once it's stored, with a `node_ts_bus.message.due_at` attribute, and it's counted in `node_ts_bus.scheduled.messages` rather than `messaging.client.sent.messages`, which only counts messages handed to the broker. When it's due, the bus' dispatcher sends it without running middleware, so that send gets no span of its own and isn't counted. The trace context was stored with it, so the process span where it's received is still a child of the original send span, and the gap between them shows how long it waited. A message stored with the `messageId` of one that's already stored is skipped, and its span is marked as dropped with the reason `duplicate`.

A reply is sent straight to the requester's return address, so its span's `messaging.destination.name` is that address rather than the message's name.

The process span is named `process <$name>`, after the message, rather than `process <destination>` as the conventions suggest. Every message on a queue would otherwise share one span name, and the message type is what tells them apart. The queue is still on the span, in `messaging.destination.name`.

An error that fails a handler is recorded on its span, and on the process span, with the span's status set to error and an `error.type` attribute of the error's class name. A [message with no handler](/guide/recoverability#messages-with-no-handler) has a process span with the `error.type` `HandlerNotRegistered` for each attempt, unless it's discarded, which is recorded as handled.

The process span ends when the message's handling does, as it did before the outcome was recorded on it. It's only exported once the message is settled, so that the span can say how. If [`dispose()` stops waiting](/getting-started/shutting-down) for a message, its span ends then, with the outcome `abandoned`.

So flush your spans after `bus.dispose()` or `bus.receive()` has resolved, rather than in middleware: after `await next()`, the message isn't settled yet, and its process span isn't there. If the broker takes long to settle a message, the span waits for that, and it's lost if the process is killed meanwhile.

The bus handles messages, and sends [stored](/guide/delayed-delivery) and [recurring](/guide/recurring-messages) ones, outside of the span that's active when you call `bus.start()`. A startup span, or that of the request that started the bus, doesn't become their parent. `bus.receive()` does keep the active span, such as a Lambda invocation's, which becomes the parent of a message that carries no trace context.

The handler span is named after the handler, so give function handlers a name:

<<< @/snippets/opentelemetry-options.ts#handler-name

Spans have these attributes:

| Attribute                                  | Value                                                                                                                                                                                                                              |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messaging.system`                         | The `messagingSystem` option. `node_ts_bus` by default                                                                                                                                                                             |
| `messaging.operation.name`                 | `send`, `publish`, `reply` or `process`                                                                                                                                                                                            |
| `messaging.operation.type`                 | `send` for a send, publish or reply, and `process` for a received message                                                                                                                                                          |
| `messaging.destination.name`               | The message's `$name` where it's sent or published, the requester's return address (`replyTo`) for a reply, and the `endpointName` option where it's received                                                                      |
| `messaging.message.id`                     | The [message id](/guide/message-attributes/message-id)                                                                                                                                                                             |
| `messaging.message.conversation_id`        | The [correlation id](/guide/message-attributes#correlation-id)                                                                                                                                                                     |
| `node_ts_bus.message.name`                 | The message's `$name`                                                                                                                                                                                                              |
| `node_ts_bus.handler.name`                 | The handler's name, on handler spans                                                                                                                                                                                               |
| `node_ts_bus.dropped.reason`               | Why a message was never sent, on send spans: `handler-failed`, `message-failed-or-returned`, `middleware-skipped`, `rejected` (which also records the error), `outbox-flush-failed` or `duplicate`                                 |
| `node_ts_bus.message.failed_attempts`      | How many earlier attempts at handling the message failed, on process spans. `0` on the first attempt                                                                                                                               |
| `node_ts_bus.message.due_at`               | When a message sent with `deliverAfter` or `deliverAt` is due, as an ISO 8601 timestamp, on its send span                                                                                                                          |
| `node_ts_bus.message.outcome`              | How the attempt ended, on process spans: `handled`, `duplicate`, `retried`, `dead-lettered`, `set-aside`, `settlement-failed` or `abandoned`. [Wide events](/guide/wide-events#what-an-event-holds) explains each                  |
| `node_ts_bus.message.retry_delay_ms`       | How long until a retried message is delivered again, on process spans                                                                                                                                                              |
| `node_ts_bus.message.queue_time_ms`        | From when the message was first sent until it was received, on process spans                                                                                                                                                       |
| `node_ts_bus.message.abandoned_deliveries` | How many deliveries before this one ended without the message being settled, on process spans, if any did                                                                                                                          |
| `node_ts_bus.message.lease_ended`          | `true` if the broker may have delivered the message again while it was handled, on process spans                                                                                                                                   |
| `node_ts_bus.settlement.error.type`        | The class name of the error that stopped the message from being settled, on process spans                                                                                                                                          |
| `node_ts_bus.fields.<name>`                | [Your own fields](#your-own-fields), on process spans                                                                                                                                                                              |
| `error.type`                               | The class name of the error, when one was thrown. For several failed handlers, it's `HandlerDispatchRejected`, and for a message a handler failed or returned without throwing, `FailMessageRequested` or `ReturnMessageRequested` |

### Your own fields

Handlers, workflow handlers and middleware can add fields to the process span with `ctx.addTelemetryFields()`:

<<< @/snippets/wide-events.ts#fields

They become the attributes `node_ts_bus.fields.roomId`, `node_ts_bus.fields.bookingId` and `node_ts_bus.fields.reserveMs`, even if the attempt fails. A field that's `null` is left out, since an attribute can't be. This needs no `withWideEvents()`, whose sampling doesn't affect spans. [Wide events](/guide/wide-events#adding-your-own-fields) has the types and limits.

## Trace context

The trace context of each send span is written into the message's [attributes](/guide/message-attributes#attributes), as W3C `traceparent` and `tracestate`, and read back where the message is received. Attributes travel with the message on every transport, including retries and the dead letter queue, so the trace continues whichever transport you use. They aren't sticky, so each message carries the context of its own send span.

Handlers see the trace context in `attributes.attributes.traceparent`. When a handler passes the attributes of the message it's handling on to a message it sends, the trace context is replaced with that of the new send span.

::: info Why attributes rather than transport headers
[Transport headers](/guide/middleware#transport-headers) are native to each transport, so where a received message keeps them differs: in AMQP headers on RabbitMQ, and in the SNS envelope in the message body on Amazon SQS. Attributes are read back the same way on every transport, including ones that don't exist yet.
:::

## Metrics

| Metric                               | Type      | Unit        | What it measures                                                                                                                                                             |
| ------------------------------------ | --------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `messaging.process.duration`         | Histogram | `s`         | How long each received message took to handle, with every handler. Failed attempts have an `error.type`                                                                      |
| `messaging.client.consumed.messages` | Counter   | `{message}` | Messages received and passed to the handlers                                                                                                                                 |
| `messaging.client.sent.messages`     | Counter   | `{message}` | Messages handed to the broker. One the transport failed to send has an `error.type`                                                                                          |
| `node_ts_bus.scheduled.messages`     | Counter   | `{message}` | Messages sent with `deliverAfter` or `deliverAt` that were stored to send later. One the persistence failed to store has an `error.type`                                     |
| `node_ts_bus.failed.messages`        | Counter   | `{message}` | Attempts at handling a message that threw, or called `failMessage()` or `returnMessage()`, so the [recoverability policy](/guide/recoverability) retried or dead lettered it |
| `node_ts_bus.critical_time`          | Histogram | `s`         | The time from when a message was sent until it was handled successfully, including the time in the queue                                                                     |

Metrics have the span attributes that don't identify a single message: `messaging.system`, `messaging.operation.name`, `messaging.operation.type`, `messaging.destination.name`, `node_ts_bus.message.name` and `error.type`.

A message is counted as sent when it reaches the transport: for one sent from a handler, that's when the outbox the message's handlers share is flushed after they resolve, and a delayed one is counted as scheduled instead, when it's stored. With the [transactional outbox](/guide/outbox), a message is counted as sent when its transaction is committed, since it's sent from the persistence if it can't be sent straight away, and a delayed one is still counted as scheduled. A message that's never sent, such as one from a handler that failed, isn't counted. Critical time is measured from the message's [`sentAt`](/guide/message-attributes/message-id), so it's only as accurate as the clocks of the sending and receiving hosts agree. A message without a `sentAt`, such as one from outside the bus, isn't measured.

::: info Retried or dead-lettered
An attempt where a handler called `failMessage()` or `returnMessage()` is recorded as failed: the process span has an error status, its duration and `node_ts_bus.failed.messages` have an `error.type` of `FailMessageRequested` or `ReturnMessageRequested`, and no critical time is recorded. The span's `node_ts_bus.message.outcome` says whether the [recoverability policy](/guide/recoverability) then retried the message or dead-lettered it. Metrics don't, since they're recorded before the message is settled.
:::

## Options

| Option            | Default                    | Description                                                                                                         |
| ----------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `messagingSystem` | `node_ts_bus`              | The `messaging.system` of every span and metric.                                                                    |
| `endpointName`    |                            | The queue the bus receives from, usually `transport.endpointName`. Process spans and metrics leave it out if unset. |
| `tracerProvider`  | the global tracer provider | The provider to create spans with.                                                                                  |
| `meterProvider`   | the global meter provider  | The provider to record metrics with. The global one is read when the first message is sent or received.             |
| `propagator`      | the global propagator      | Writes and reads the trace context. The SDK sets the global one to W3C trace context.                               |

Passing providers keeps a bus' telemetry apart, such as when [several buses](/guide/multiple-buses) run in one process:

<<< @/snippets/opentelemetry-options.ts#providers

## Semantic conventions

Span, metric and attribute names follow the [OpenTelemetry messaging semantic conventions](https://opentelemetry.io/docs/specs/semconv/messaging/), version 1.43.0. Those conventions aren't stable yet, so the package is pinned to that version, and reports it as the schema url of its tracer and meter. A release that moves to a newer version says so in its changelog, along with any metric it renames. Names that start `node_ts_bus.` are the package's own, for what the conventions don't cover.

## See also

- [Middleware](/guide/middleware)
- [Wide events](/guide/wide-events#which-one-do-i-need), for one log record per message instead
- [Message ids and idempotent handlers](/guide/message-attributes/message-id)
- [Correlation id](/guide/message-attributes#correlation-id)
- [`openTelemetry`](/api/bus-opentelemetry/functions/openTelemetry) and [`OpenTelemetryOptions`](/api/bus-opentelemetry/interfaces/OpenTelemetryOptions) in the API reference
