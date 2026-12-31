---
title: Several aggregates and workflows
titleTemplate: 'DDD process managers and sagas in TypeScript | @node-ts/ddd'
description: Change one DDD aggregate per transaction, let the others follow with events, and use a workflow (saga or process manager) for processes with steps and timeouts.
---

# Several aggregates and workflows

::: info This page needs the bus
The messages and workflows here are those of [@node-ts/bus](/guide/concepts).
:::

**Change one aggregate in each transaction.** If an order is paid for and the customer earns points, publish that the order is paid, and add the points in a handler of that message. The points are right a moment later, and neither has to wait for the other.

It's a guideline that the library doesn't enforce. Two aggregates that one handler changes are kept or dropped together, if you [await one call before the next](/ddd/repositories#change-one).

## A process with several steps

Some processes wait for something, or give up after a while. That's a **process manager** in DDD, and a [workflow](/guide/workflows) here. This one has an order paid for within a day, and then shipped:

<<< @/snippets/ddd/order-workflow.ts#workflow

**The workflow decides what's next, and the order decides what's allowed.** When the time is up, it asks to cancel the order, and doesn't assume that it was. If the payment arrives at that very moment, the order settles which came first:

- **The payment did.** The order refuses to be cancelled, and publishes `OrderPaid`, which has the workflow ship it.
- **The cancellation did.** The order publishes `OrderCancelled`, which ends the workflow. When the payment comes, it publishes `RefundDue`, and Billing gives the money back.

### One process for each order

Messages can arrive twice, and in any order. `orderId` is the workflow's [key](/guide/workflows/creating-a-workflow#one-instance-for-each-key), which the database keeps unique, so an order never has two processes:

- **A second `OrderPlaced`** for the same order doesn't ask for a second payment.
- **An `OrderCancelled` that's handled first** starts the process and completes it. The `OrderPlaced` that follows finds it completed, and doesn't ask for a payment at all.

This holds for as long as the completed process stays in the database. It needs [`withOutbox()`](/guide/outbox) too, so that the process and what it sends are saved together.

`OrderPaid` doesn't start a process, so it's ignored if there's none. That's fine here, since nobody pays before the process has asked for it.

## See also

- [Workflows (sagas)](/guide/workflows)
- [Testing a workflow](/ddd/testing#on-the-bus)
