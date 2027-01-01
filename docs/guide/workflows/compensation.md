---
title: Undoing a step (compensation)
titleTemplate: 'Compensation in sagas: undoing a step | @node-ts/bus'
description: How a saga undoes an earlier step when a later one fails or comes too late, with a refund as its example, and how orchestration differs from choreography.
---

# Undoing a step (compensation)

No transaction spans several services, so a [workflow](/guide/workflows) can't roll back what another service has already done. It sends a command that undoes it instead, such as a refund for a payment. That's called **compensation**.

**You write it yourself.** The bus doesn't know what undoes a step, and never undoes one on its own. It gives you the parts: saved state, timeouts, and commands that are retried.

## Refunding a payment

In the [tutorial](/tutorial/saga), an order is cancelled if it isn't paid for in time. But the payment can still arrive after that, and then the customer has to get it back. This is a shorter version of that workflow, with the shipping left to another service:

<<< @/snippets/compensation.ts#state

<<< @/snippets/compensation.ts#workflow

- **The timeout doesn't refund anything**, since the workflow doesn't know yet whether the customer was charged. It cancels the order, and the workflow stays running so that it can still handle a payment.
- **`PaymentReceived` looks at the status.** If the order was cancelled, it's the payment that has to be undone.
- **The state has the amount**, since the refund needs it, and `PaymentReceived` doesn't carry it.
- **`PaymentReceived` finds its order by itself** if it's published while handling `RequestPayment`. If it comes from elsewhere, such as a payment provider's webhook, [map it by `orderId`](/guide/workflows/handling#mapping-by-message-fields), or it's ignored and the customer isn't refunded.
- **Each `OrderPlaced` starts an instance.** To have only one for each order, [start it by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key).

An order that's never paid for leaves its workflow running. To end it, have the workflow send itself a second [timeout](/guide/workflows/timeouts), for when a payment can no longer arrive.

## Finding out that a step failed

A message that fails every attempt goes to the [dead letter queue](/guide/recoverability) of the service that handles it. **The workflow isn't told.** It can only find out in two ways:

- **An event that says so.** If a card is declined, have the payment service publish an event such as `PaymentDeclined`, and handle it with `when`. Don't throw an error for it: the message would be retried, and the card declined again.
- **A timeout**, for when nothing is heard at all.

After a timeout, the step can still happen, such as when its dead letter is replayed. That's why the workflow above handles a late payment.

If a handler of the workflow itself throws, there's nothing to undo in other services: the messages it sent are [dropped](/guide/workflows#reliability), and it runs again.

## Writing the commands that undo

- **Save what has been done in the state**, and undo only that.
- **An undo can arrive before its step**, since messages can arrive in any order. Send it once you know that the step happened, as above. Otherwise, have its handler save that the step was undone, and the step's handler refuse it. Both can run at the same moment, so have them write the same [key](/guide/idempotent-handlers#a-key-in-your-own-table).
- **Leave what can't be undone until last.** A parcel that's on its way, or an email that was sent, can't be taken back. Take the payment first, and then ship.
- **Undoing isn't erasing.** The customer sees a charge and a refund. Other services may have acted on the step in the meantime.
- **Undoing can fail too.** `RefundPayment` is retried and dead-lettered like any message. The workflow above completes once it has sent it. To wait until the money is back, have the payment service publish `PaymentRefunded`, and complete when that arrives.
- **Make its handler [idempotent](/guide/idempotent-handlers)**, so that a copy of the command doesn't refund twice.

Use [`withOutbox()`](/guide/outbox), so that the workflow's state and the command that undoes a step are saved together. Without it, a crash between the two can lose the refund.

## Orchestration and choreography

Here, one workflow knows the whole process and tells each service what to do, which is called **orchestration**. In **choreography** there's no workflow: each service reacts to the events of the others, so the payment service would handle an event that the order was cancelled, and refund it, or refuse the payment if that comes later. That's less to write for a step or two, but with more of them, no single place shows the process or what undoes it.

## See also

- [A saga](/tutorial/saga), which builds this step by step and runs it
- [Timeouts](/guide/workflows/timeouts)
- [Testing a workflow](/guide/testing#running-a-workflow), from message to message
- [Several aggregates and workflows](/ddd/workflows), for domain-driven design
