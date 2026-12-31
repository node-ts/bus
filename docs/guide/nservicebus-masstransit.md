---
title: Coming from NServiceBus or MassTransit
titleTemplate: ':title to Node.js | @node-ts/bus'
description: The terms of NServiceBus and MassTransit with their equivalents in @node-ts/bus, what works differently, and what's missing.
---

# Coming from NServiceBus or MassTransit

If you've built message-driven systems in .NET, you know most of `@node-ts/bus` already. This page matches the terms, and then covers what will surprise you and what isn't here.

It describes NServiceBus 10 and MassTransit 9, from their public documentation, read on **29 December 2026**. The [sources](#sources) are at the end.

## Terms

A dash means we found no direct equivalent in that project's docs.

| NServiceBus                   | MassTransit                                     | @node-ts/bus                                                                                                                      |
| ----------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Endpoint                      | Receive endpoint                                | A bus, whose [transport](/transports) reads one queue                                                                             |
| Endpoint instance             | Bus instance on the same queue                  | Another process with the same queue name                                                                                          |
| Send-only endpoint            | –                                               | `asSendOnly()`                                                                                                                    |
| `ICommand`, `IEvent`          | Any type, sent or published                     | [`Command` and `Event`](/guide/messages) classes, or `defineCommand` and `defineEvent`                                            |
| `IHandleMessages<T>`          | `IConsumer<T>`                                  | [`handlerFor(Message, fn)`](/guide/messages/commands#handling-a-command), or a class that implements `Handler`                    |
| `IMessageHandlerContext`      | `ConsumeContext<T>`                             | [`HandlerContext`](/api/bus-core/interfaces/HandlerContext), the handler's third argument                                         |
| `IMessageSession`             | `IBus`, `IPublishEndpoint`                      | `bus.send()` and `bus.publish()`                                                                                                  |
| `context.Reply()`             | `RespondAsync()`                                | [`ctx.reply()`](/guide/workflows/request-reply)                                                                                   |
| Saga                          | Saga state machine                              | [Workflow](/guide/workflows), with `defineWorkflow` or a class                                                                    |
| `ContainSagaData`             | Saga instance                                   | [`WorkflowState`](/guide/workflows/state)                                                                                         |
| `IAmStartedByMessages<T>`     | `Initially`                                     | [`startedBy`](/guide/workflows/creating-a-workflow#starting-it)                                                                   |
| Saga correlation              | Event correlation                               | [`lookup` and `mapsTo`](/guide/workflows/handling#mapping-by-message-fields), or the default mapping by workflow id               |
| `MarkAsComplete()`            | `Finalize()`                                    | [`ctx.complete()`](/guide/workflows/creating-a-workflow#completing-it)                                                            |
| `RequestTimeout()`            | `Schedule` in a state machine                   | A message sent with [`deliverAfter`](/guide/workflows/timeouts), handled like any other                                           |
| Delayed delivery              | Message scheduler                               | [`deliverAfter` and `deliverAt`](/guide/delayed-delivery)                                                                         |
| –                             | Recurring messages, with Quartz.NET or Hangfire | [`withSchedule()`](/guide/recurring-messages)                                                                                     |
| Immediate and delayed retries | Retry and redelivery                            | One [recoverability policy](/guide/recoverability)                                                                                |
| Error queue                   | `_error` queue                                  | The service's [dead letter queue](/guide/recoverability)                                                                          |
| Outbox                        | Transactional outbox, for consumers             | [`withOutbox()`](/guide/outbox)                                                                                                   |
| Transactional session         | Transactional outbox, for the bus               | [`bus.transaction()`](/guide/outbox#outside-a-handler)                                                                            |
| Pipeline behavior             | Middleware filter                               | [Middleware](/guide/middleware)                                                                                                   |
| Persistence                   | Saga repository                                 | [Persistence](/persistence)                                                                                                       |
| Installers                    | Topology, which the bus creates                 | [`bus provision`](/guide/provisioning)                                                                                            |
| Concurrency limit             | Concurrent message limit                        | `withConcurrency()`                                                                                                               |
| Testing package               | Test harness                                    | [`handlerContext()`](/guide/testing#testing-a-handler), [`testWorkflow()`](/guide/testing#running-a-workflow) and `InMemoryQueue` |

A handler looks like this. Its arguments are the message, its attributes and the context:

<<< @/snippets/commands.ts#function-handler

A workflow has no state machine and no base class to extend, unless you want one. `startedBy` and `when` take the place of the interfaces or the `During` blocks:

<<< @/snippets/workflows/fulfilment-workflow.ts

## What works differently

### Messages

- **Commands aren't routed to an endpoint.** NServiceBus maps a command to one endpoint, and MassTransit's `Send` takes an address. Here, a command goes to [every service that handles it](/guide/messages/commands#sending-a-command). Nothing stops two services from handling one, so make sure that only one does.
- **A message is known by its `$name`**, a string you choose, not by its type. Handling a base class doesn't get you the messages that extend it, as polymorphic routing does in both .NET libraries.
- **Dates and classes need type information.** Messages are JSON, and TypeScript's types are gone at runtime, so the bus restores them from [generated message types](/guide/serializers/message-types).

### Workflows

- **A starting message starts a new instance, unless you give it a key.** Both .NET libraries first look for an instance that the message correlates to. Here, that takes a mapping on [`startedBy`](/guide/workflows/creating-a-workflow#one-instance-for-each-key), with `ifRunning: 'continue'` to do the same as they do. Without one, two messages for the same order start two workflows. `withOutbox()` skips a second copy of one message, not a second message for the same order.
- **A completed instance keeps its key.** In NServiceBus, a message that starts a saga starts another once the first is complete, since its data is deleted. Here it's ignored, unless the mapping has [`ifCompleted: 'startNew'`](/guide/workflows/creating-a-workflow#after-it-completes).
- **State is returned, not changed.** The state a handler gets is read-only. Return the fields to update.
- **Correlation follows the messages.** Messages sent from a workflow carry its id, and so do the messages sent while handling those, so they [find their instance](/guide/workflows/handling#default-mapping) without a mapping, events included. NServiceBus does this for replies to a saga.
- **Completed state is kept**, with the status `complete`. Delete old rows yourself if you don't want them.
- **There are no named states.** Keep a status field in the state and check it in the handlers.

### Reliability

- **There's one kind of retry.** Every retry goes back through the queue, after a growing delay. By default a message is handled [up to 10 times](/guide/recoverability#the-default-policy) over about 41 minutes. NServiceBus retries at once and then after delays, and MassTransit moves a message to the error queue on its first failure unless you configure retries.
- **A message with no handler is retried**, and then dead-lettered, so that a rolling deployment doesn't lose it. MassTransit moves it to a `_skipped` queue.
- **A handler's messages are always held back** until it succeeds, as in NServiceBus. MassTransit needs an outbox for that. They're only safe from a crash with `withOutbox()`.
- **There are no transaction modes.** The transport is never part of a transaction with your database, not even [Postgres with Postgres](/transports/postgres#the-transactional-outbox). Use `withOutbox()`.
- **Delayed messages are kept in the persistence** on every transport, so they need a [durable one](/guide/delayed-delivery#choosing-a-persistence). Events can be delayed too.

### Running it

- **Concurrency is 1** until you set it. NServiceBus uses the number of processors, and at least 2.
- **Nothing is created at startup.** Queues, topics and tables are created by `bus provision` when you deploy, unless you turn on `withAutoProvision()`.
- **A container is optional.** Handlers get what they need from closures. Use [`withContainer()`](/guide/dependency-injection) if you prefer classes with injected dependencies.

### Moving a system over

The libraries don't read each other's messages. To connect a Node.js service to an existing .NET system, take its messages in a [custom handler](/guide/messages/system-messages) and publish events of your own from there.

## What's missing

| Missing                                                                | Instead                                                                                                                                           |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| A dashboard, such as ServicePulse or MassTransit's (in early access)   | Your broker's tools, [failure metadata](/guide/recoverability#failure-metadata) on each dead letter, and [OpenTelemetry](/guide/opentelemetry)    |
| An audit queue, as in NServiceBus                                      | [Middleware](/guide/middleware#auditing-handled-messages) that records handled messages                                                           |
| Waiting for a reply, as with callbacks or MassTransit's request client | A workflow that [handles the reply](/guide/workflows/request-reply)                                                                               |
| Routing slips, as in MassTransit                                       | A workflow that sends each step's command, and the ones that undo them                                                                            |
| Job consumers, as in MassTransit                                       | [A task for each job](/guide/long-running-processes)                                                                                              |
| Claim check for large data (DataBus, `MessageData`)                    | Store the data yourself and send its key                                                                                                          |
| `Fault<T>` events, as in MassTransit                                   | Publish an event of your own when a step can't succeed                                                                                            |
| A handler for messages whose saga isn't found, as in NServiceBus       | The bus deletes the message, and logs a warning, or [retries it](/guide/workflows/handling#messages-that-arrive-early) with `ifNotFound: 'retry'` |
| Cancelling a scheduled message, as MassTransit can on some transports  | [Ignore it](/guide/workflows/timeouts#when-the-step-already-happened) when it arrives                                                             |

There are fewer adapters too: see [Transports](/transports) and [Persistence](/persistence) for the ones maintained here, or [write your own](/transports/custom). The rest of what the library leaves out is in [Comparison](/guide/comparison#what-this-library-doesn-t-do).

## Sources

All read on 29 December 2026.

- **NServiceBus:** [endpoints](https://docs.particular.net/nservicebus/endpoints/), [messages](https://docs.particular.net/nservicebus/messaging/messages-events-commands), [interfaces as messages](https://docs.particular.net/nservicebus/messaging/messages-as-interfaces), [routing](https://docs.particular.net/nservicebus/messaging/routing), [polymorphic routing](https://docs.particular.net/nservicebus/messaging/dynamic-dispatch-and-routing), [replies](https://docs.particular.net/nservicebus/messaging/reply-to-a-message), [callbacks](https://docs.particular.net/nservicebus/messaging/callbacks), [sagas](https://docs.particular.net/nservicebus/sagas/), [correlation](https://docs.particular.net/nservicebus/sagas/message-correlation), [timeouts](https://docs.particular.net/nservicebus/sagas/timeouts), [saga not found](https://docs.particular.net/nservicebus/sagas/saga-not-found), [recoverability](https://docs.particular.net/nservicebus/recoverability/), [delayed delivery](https://docs.particular.net/nservicebus/messaging/delayed-delivery), [outbox](https://docs.particular.net/nservicebus/outbox/), [batched dispatch](https://docs.particular.net/nservicebus/messaging/batched-dispatch), [transactional session](https://docs.particular.net/nservicebus/transactional-session/), [transactions](https://docs.particular.net/transports/transactions), [pipeline](https://docs.particular.net/nservicebus/pipeline/manipulate-with-behaviors), [installers](https://docs.particular.net/nservicebus/operations/installers), [tuning](https://docs.particular.net/nservicebus/operations/tuning), [auditing](https://docs.particular.net/nservicebus/operations/auditing), [claim check](https://docs.particular.net/nservicebus/messaging/claimcheck/), [testing](https://docs.particular.net/nservicebus/testing/), [ServicePulse](https://docs.particular.net/servicepulse/).
- **MassTransit:** [messages](https://masstransit.massient.com/concepts/messages/), [consumers](https://masstransit.massient.com/concepts/consumers/), [producers](https://masstransit.massient.com/concepts/producers/), [requests](https://masstransit.massient.com/concepts/requests/), [exceptions](https://masstransit.massient.com/concepts/exceptions/), [saga state machines](https://masstransit.massient.com/concepts/saga-state-machines/), [scheduled events](https://masstransit.massient.com/guides/saga-state-machines/schedule-event/), [outbox](https://masstransit.massient.com/concepts/outbox/), [middleware](https://masstransit.massient.com/concepts/middleware/), [routing slips](https://masstransit.massient.com/concepts/routing-slips/), [job consumers](https://masstransit.massient.com/concepts/job-consumers/), [topology](https://masstransit.massient.com/configuration/topology/), [schedulers](https://masstransit.massient.com/configuration/schedulers/), [concurrency](https://masstransit.massient.com/configuration/middleware/concurrency-limit/), [message data](https://masstransit.massient.com/configuration/message-data/), [unit tests](https://masstransit.massient.com/guides/unit-testing/), [dashboard](https://masstransit.massient.com/configuration/dashboard/).

## Trademarks

NServiceBus is a trademark of Particular Software. MassTransit and the other names mentioned belong to their respective owners. @node-ts/bus is not affiliated with or endorsed by any of them.

## See also

- [Concepts](/guide/concepts), for the vocabulary used in these docs
- [Handling messages](/getting-started/handling-messages), to write a first handler
- [A complete workflow](/guide/workflows/example), complete and runnable
- [Comparison](/guide/comparison) with other Node.js libraries
