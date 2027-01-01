---
title: Workflows (sagas)
titleTemplate: 'Workflows: the saga pattern in TypeScript | @node-ts/bus'
description: "Write sagas, or process managers, in TypeScript: workflows that coordinate long processes across services, with state that's saved between steps."
---

# Workflows (sagas)

Workflows coordinate processes in a distributed system. This page explains what they're for and how they work, and the pages after it show how to write one.

A business process is often a series of steps. Each step is a command, and the next one runs once the one before it completes. Fulfilling an order might mean taking payment, picking stock, shipping and sending a receipt. Some steps depend on others, and the whole process might take seconds or weeks.

That's hard in a distributed system. You can't choose which instance of a service receives the event that triggers the next step, so you can't keep the process' state in memory. A workflow solves this: it subscribes to the messages of its process, decides what to do next, and sends commands. This is the **saga pattern**, and a workflow is also called a saga or a process manager. Its state is kept in a [persistence](/persistence) such as Postgres, so any instance of the service can carry on from where the last step left off, and a restart loses nothing.

<Diagram src="/diagrams/workflow.svg" alt="A fulfilment workflow is started by ItemPurchased and sends ShipItem. When ItemShipped arrives it sends EmailReceipt, and when ReceiptEmailed arrives it completes." caption="The fulfilment workflow used in these guides" />

A workflow has:

- a [state](/guide/workflows/state), a class that extends `WorkflowState`, with a unique `$name`
- one or more messages that [start](/guide/workflows/creating-a-workflow#starting-it) a new instance of it, or one for each [key](/guide/workflows/creating-a-workflow#one-instance-for-each-key), such as an order id
- messages that it [handles](/guide/workflows/handling) once it's running, and how to find the instance each one is for
- a step that [completes](/guide/workflows/creating-a-workflow#completing-it) it, after which it handles no more messages

A workflow can be declared with functions, using `defineWorkflow`, or as a class that extends `Workflow`. Both are handled, persisted and retried the same way, and can be mixed in one bus.

## Reliability

Workflows have the same guarantees as other [handlers](/getting-started/handling-messages). If a step fails, its state isn't saved and the messages it sent are dropped, and the message goes back on the queue to be retried.

The failure is logged at error level as a [`WorkflowHandlerFailed`](/api/bus-core/classes/WorkflowHandlerFailed), which names the workflow, the instance's `$workflowId` and the message, and keeps the error the handler threw in `cause`. A failure to save the state the step returned is reported the same way.

The persistence uses optimistic concurrency: the state has a `$version`, and saving fails if another handler saved the same instance since it was read. The message is then retried with the latest state, so there's no need for locks.

::: warning Retried startedBy messages
Messages are delivered at least once. Without [`withOutbox()`](/guide/outbox), a message that starts a workflow isn't deduplicated: if it's delivered twice, such as when the broker redelivers it after the new state was saved, a second instance is started. With it, the [inbox](/guide/outbox#the-inbox) skips a copy of a message the endpoint has already handled, within 7 days. A message retried because another of its handlers failed doesn't start one: the state is only saved once every handler resolves. Neither stops two messages for the same order from starting two instances. To have only one, [start the workflow by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key).
:::

## See also

- [Writing a workflow](/guide/workflows/creating-a-workflow)
- [A complete workflow](/guide/workflows/example), the whole code of one
- [Request and reply](/guide/workflows/request-reply), a workflow that asks another service and handles its reply
- [Timeouts](/guide/workflows/timeouts), a step that times out if a message doesn't arrive in time
- [Undoing a step](/guide/workflows/compensation), when a later one fails or comes too late
- [Several aggregates and workflows](/ddd/workflows), for domain-driven design
- [Persistence](/persistence)
