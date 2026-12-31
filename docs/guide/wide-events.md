---
title: Wide events
description: Log each message a service handles as one structured record with its outcome, timing and your own fields, and sample it at high throughput.
---

# Wide events

A wide event is one record that holds everything about one piece of work, instead of many log lines that each hold a part. The bus can report one for each message it handles: what it was, which handlers ran, how long it took, how it ended, and fields of your own. Send them to a tool that can filter and group by any field, such as Honeycomb, Datadog, Axiom or ClickHouse. This page covers turning them on, what they hold, and keeping their number down.

## Which one do I need?

| Turn on                                   | What you get                                                                                               | For                                                                            |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [`openTelemetry()`](/guide/opentelemetry) | Traces, metrics, and one span for each message with its outcome and [your fields](#adding-your-own-fields) | Tools that take OpenTelemetry. **Recommended** unless you have a reason not to |
| [`withWideEvents()`](#turning-them-on)    | One log record for each message, through your own logger, with the same facts                              | Teams that mostly query logs, or don't use OpenTelemetry                       |
| Neither                                   | The bus' [normal logs](/guide/loggers) and [`bus.health()`](/guide/health-checks)                          | A service that needs no more than that                                         |

You rarely need both, since they say the same about each message. Whichever you choose, don't alert on events or spans that are [sampled](#sampling): use [metrics and the dead letter queue](/guide/scaling-and-monitoring).

## Turning them on

Give `withWideEvents()` a function that passes each event on. This one logs them with [pino](https://getpino.io), and any logger that takes an object works:

<<< @/snippets/wide-events.ts#pino

It logs a line like this for each message, here formatted:

```json
{
  "level": 30,
  "service": "reservations",
  "version": "1.4.2",
  "outcome": "handled",
  "messageName": "reservations/reserve-room",
  "messageId": "0b0e2b5c-6d0f-4d4c-9d57-0f6f3f2f9f0e",
  "correlationId": "5f0c2a3e-9a51-4c57-8f43-0a4b1b6d7a11",
  "endpoint": "reservations-service",
  "handlers": ["reserveRoom"],
  "attempt": 1,
  "receivedAt": "2026-12-31T01:02:03.004Z",
  "queueTimeMs": 12,
  "durationMs": 48.2,
  "sent": [
    {
      "kind": "publish",
      "messageName": "reservations/room-reserved",
      "messageId": "c8f1b7f4-3f0e-4a53-8a0e-7c1e8a3b2d10"
    }
  ],
  "sentCount": 1,
  "fields": { "roomId": "room-1", "bookingId": "booking-1" },
  "sampleRate": 1,
  "msg": "Message settled"
}
```

The bus doesn't wait for the function. If it throws or rejects, the bus logs that, at most once a minute, and the message isn't affected. It does run on the thread that handles messages, so do slow work elsewhere, such as in a [pino transport](https://getpino.io/#/docs/transports). If your logger keeps lines in memory, flush it after `bus.dispose()` resolves, since the last events are reported by then.

A service that doesn't call `withWideEvents()` reports none.

## Adding your own fields

What makes an event useful is mostly what your code knows: the customer, the size of the order, whether a cache was hit. Add it from a handler, a workflow handler or [middleware](/guide/middleware) with `ctx.addTelemetryFields()`:

<<< @/snippets/wide-events.ts#fields

They're reported together in `fields`, even if the attempt fails, so they can't clash with the bus' own. Adding a name again replaces its value, whichever handler added it first. `addTelemetryFields` is optional in the type of a context, hence the `?.`, so that a fake context you wrote yourself still compiles. The bus always has it. Without `withWideEvents()` or [OpenTelemetry](#with-opentelemetry), the fields go nowhere, so handlers don't need to know which of them is on.

A value is a string, number, boolean, `Date`, `bigint` or `null`. A `Date` is reported as an ISO 8601 timestamp, and a `bigint`, `NaN` or `Infinity` as text. An event has at most 50 fields. `droppedFields` counts those over it. Text is cut off after 1,000 characters, and names after 200.

In a test, [`handlerContext()`](/guide/testing) and `workflowContext()` keep the fields in `telemetryFields`, as does the result of `testWorkflow()`:

<<< @/snippets/wide-events.ts#testing

## What an event holds

There's one event for each attempt at handling a message, so a message that's retried twice has three. It's reported once the message is settled, which is when it has been deleted, returned to the queue or dead-lettered. `outcome` says which:

| Outcome             | What happened                                                                                                                                                                                      | Sampled |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `handled`           | It was handled and deleted. That includes one that middleware skipped, or that was [discarded](/guide/recoverability#discarding-them), whose `handlers` is empty                                   | Yes     |
| `duplicate`         | The [inbox](/guide/outbox) showed that it was handled before, so its handlers were skipped                                                                                                         | Yes     |
| `retried`           | It failed, and is delivered again after `retryDelayMs`                                                                                                                                             | No      |
| `dead-lettered`     | It failed, and was moved to the dead letter queue. One that can't be read has no `messageName`                                                                                                     | No      |
| `set-aside`         | It was put back without counting an attempt, such as because the bus was shutting down, or its workflow's [key was held](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key) | No      |
| `settlement-failed` | The broker or database failed to delete, return or dead-letter it, so it's likely to be delivered again. `settlementError` says why, and `error` if it also failed                                 | No      |
| `abandoned`         | [`dispose()` stopped waiting](/getting-started/shutting-down) for its handler. It's delivered again                                                                                                | No      |

The outcome is what the bus asked the broker to do, and not every broker confirms that. RabbitMQ, for example, doesn't confirm that it deleted a message, and its transport can dead-letter one that's reported as `retried` or `set-aside`, such as when the service's queue is gone.

The other fields are listed at [`WideEvent`](/api/bus-core/interfaces/WideEvent). These need some care:

- `sent` has the first 20 messages that were sent while it was handled, and `sentCount` how many there were. Only messages that were handed to the broker, stored to send later or committed with the [outbox](/guide/outbox) count. Those that a failed attempt dropped don't.
- `queueTimeMs` is measured from when the message was first sent, so for a retry it includes the earlier attempts, and it depends on the clocks of both hosts.
- `leaseEnded` is `true` if the broker may have delivered the message again while it was being handled, whatever the outcome says.
- `abandonedDeliveries` is how many earlier deliveries ended with no outcome. A process that's killed can't report an event, and this is where it shows, on a transport that [can tell](/guide/recoverability#messages-that-never-finish).

A transport from before wide events were added, or a [custom one](/transports/custom) that doesn't call `reportUnreadableMessage()`, reports no event for a message it can't read. The message is still dead-lettered.

## Private data

An event never holds a message's body, attributes or return address, a workflow's state, or the broker's raw message. It does hold these, which can come from outside the bus:

- **The text of errors.** The bus' own errors don't quote messages, but an error that your code or a library throws can say anything, such as a database's error that quotes the row. An error of a broker's or database's driver, including `settlementError`, can name its host and port. Only its name and the first 1,000 characters of its message are reported, without a stack. To keep it out, report a copy without it, as below.
- **The message's ids.** Whoever sent the message chose its `messageId` and `correlationId`.
- **Your fields**, which are reported as you add them.

<<< @/snippets/wide-events.ts#error-text

## Sampling

A busy service can produce more events than are worth keeping. Sample the successes, which are mostly alike, and keep everything that's unusual:

<<< @/snippets/wide-events.ts#sampling

The bus decides once it knows how the attempt ended, so failures are always reported, whatever the rate. An event that's left out is never built, so sampling also saves most of the cost.

Each event has a `sampleRate`, the share of events like it that are reported, so it stands for `1 / sampleRate` messages. To count messages, add up `1 / sampleRate` rather than counting events. For an average, weigh each event by it. Some tools do this for you if you name the field for them. Honeycomb, for example, takes the inverse:

<<< @/snippets/wide-events.ts#honeycomb

Some advice on choosing a rate:

- Start without sampling, and lower the rate when the cost or volume bothers you. 100 messages a second is about 9 million events a day, and 1% of those still says a lot.
- Set `slowerThanMs` to something above the normal duration, so that the slow ones, which you'll want to look at, are all there. If it's too low, nearly everything is kept.
- The choice is random for each attempt, so with a low rate you won't have every message of one correlation id. Use [OpenTelemetry](/guide/opentelemetry) and its sampling to follow whole conversations.
- A failing dependency makes every message fail, and every failure is reported, on each attempt. If your tool charges by volume, set a limit there too.
- Alert on [metrics](/guide/opentelemetry#metrics) and the [dead letter queue](/guide/scaling-and-monitoring), not on events. Use events to find out why.

## With OpenTelemetry

With [`@node-ts/bus-opentelemetry`](/guide/opentelemetry), you rarely need wide events too. Its process span is already one record for each attempt, and it gets the outcome and your fields as attributes, such as `node_ts_bus.fields.roomId`:

<<< @/snippets/wide-events.ts#opentelemetry

This works without `withWideEvents()`, and that option's sampling doesn't apply to spans: use a sampler of the OpenTelemetry SDK, or tail sampling in the Collector, which can keep the spans whose `node_ts_bus.message.outcome` isn't `handled`.

## See also

- [Middleware](/guide/middleware#knowing-how-a-message-was-settled), to get the same facts in a plugin of your own with `context.onSettled()`
- [Logging](/guide/loggers), for the bus' own logs
- [Monitoring and scaling](/guide/scaling-and-monitoring), for what to alert on
- [`withWideEvents`](/api/bus-core/classes/BusConfiguration#withwideevents), [`WideEvent`](/api/bus-core/interfaces/WideEvent) and [`WideEventsOptions`](/api/bus-core/interfaces/WideEventsOptions) in the API reference
