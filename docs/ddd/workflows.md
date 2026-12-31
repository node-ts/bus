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

::: warning Start it with the message that everything follows from
Messages can arrive in any order, and one for a workflow that hasn't started yet is ignored, with a warning. So if a customer cancels an order before the workflow above has handled `OrderPlaced`, the workflow misses that, and stays open. The order is still right, since it doesn't depend on the workflow.

And start it once for each order. The bus skips a copy of the same message, but a second message about the same order [starts a second workflow](/guide/workflows#reliability).
:::

## See also

- [Workflows (sagas)](/guide/workflows)
- [Testing a workflow](/ddd/testing#on-the-bus)
