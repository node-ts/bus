---
title: 5. A saga
description: Write a saga in TypeScript that follows an order across services, with a timeout that cancels it and a refund for a payment that comes too late.
---

# 5. A saga

An order takes several steps, in several services, and any of them can take long or never happen. A **saga** follows it from start to end. The bus calls it a [workflow](/guide/workflows): a set of handlers that share saved state, one instance for each `OrderPlaced`.

On this page you'll write Shipping, whose workflow does this for each order:

1. When the order is placed, set the goods aside and ask Billing for the payment.
2. When it's paid, ship the goods.
3. When it isn't paid within 20 seconds, put the goods back and cancel the order.
4. When it's paid after that, refund it.

Until now Sales asked for the payment. Now Shipping does, so that nobody pays for goods that aren't there.

## Add the messages

Shipping publishes two events, and Billing gets a second command:

::: code-group

<<< @/../examples/order-fulfilment/messages/src/shipping.ts [messages/src/shipping.ts]

<<< @/../examples/order-fulfilment/messages/src/billing.ts{17-24} [messages/src/billing.ts]

<<< @/../examples/order-fulfilment/messages/src/index.ts{3} [messages/src/index.ts]

:::

## Write the workflow

Create Shipping the way you created Billing:

```sh
mkdir -p shipping/src
cp sales/tsconfig.json shipping/
cp sales/src/env.ts sales/src/index.ts shipping/src/
```

::: code-group

<<< @/../examples/order-fulfilment/shipping/src/shipping-workflow.ts [shipping/src/shipping-workflow.ts]

<<< @/../examples/order-fulfilment/shipping/src/payment-overdue.ts [shipping/src/payment-overdue.ts]

<<< @/../examples/order-fulfilment/shipping/src/bus.ts [shipping/src/bus.ts]

<<< @/../examples/order-fulfilment/shipping/src/transport.ts [shipping/src/transport.ts]

<<< @/../examples/order-fulfilment/shipping/src/persistence.ts [shipping/src/persistence.ts]

<<< @/../examples/order-fulfilment/shipping/package.json [shipping/package.json]

:::

- **`startedBy`** creates an instance for each `OrderPlaced`. What the handler returns is its state, which is saved in Postgres. Two orders placed with the same id start two instances, which both ship. [Starting a workflow by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key) has only one.
- **`when`** handles a later message with the state of its order, and returns what changed. The handlers don't have to look the order up: messages sent from a workflow carry its id, and so do those sent in answer to them, such as `PaymentReceived`.
- **The timeout** is a command that the workflow sends itself, to be delivered later. It also waits in Postgres, so it survives a restart. It isn't in the messages package, since it's nobody else's business.
- **`ctx.complete()`** ends the instance. A cancelled order isn't complete yet, because its payment can still come in.

## Change Sales and Billing

Billing handles the new command. Sales no longer asks for the payment, and hears more about its orders:

::: code-group

<<< @/../examples/order-fulfilment/billing/src/refund-payment-handler.ts [billing/src/refund-payment-handler.ts]

<<< @/../examples/order-fulfilment/billing/src/bus.ts{4,19} [billing/src/bus.ts]

<<< @/../examples/order-fulfilment/sales/src/place-order-handler.ts{2,8} [sales/src/place-order-handler.ts]

<<< @/../examples/order-fulfilment/sales/src/order-updates.ts{2,10-17} [sales/src/order-updates.ts]

<<< @/../examples/order-fulfilment/sales/src/bus.ts{2-7,23-24,26} [sales/src/bus.ts]

:::

Billing's handler for `RequestPayment` stays as it is. It never knew who asked.

## Run all three

Press Ctrl+C in every terminal, since all the code changed. Then install and provision again:

```sh
npm install
npm run provision
```

::: code-group

```sh [Sales]
npm run dev -w sales
```

:::

::: code-group

```sh [Billing]
npm run dev -w billing
```

:::

::: code-group

```sh [Shipping]
npm run dev -w shipping
```

:::

Once all three are waiting for messages, place an order:

```sh
npm run order
```

::: code-group

```text [Shipping]
Waiting for messages. Press Ctrl+C to stop.
Set a kettle aside for order-…
Shipped a kettle for order-…
```

:::

::: code-group

```text [Billing]
Waiting for messages. Press Ctrl+C to stop.
Charged $45.00 for order-…
```

:::

::: code-group

```text [Sales]
Waiting for messages. Press Ctrl+C to stop.
Placed order-… for a kettle
order-… is paid
order-… is on its way
```

:::

The last two lines of Sales can swap. They come from different services, and messages don't always arrive in the order they were sent.

## Let the time run out

Press Ctrl+C in the Billing terminal, and place an order that nobody charges for:

```sh
npm run order
```

20 seconds later, Shipping stops waiting:

::: code-group

```text [Shipping]
Set a kettle aside for order-…
Put a kettle back, since order-… wasn't paid in time
```

:::

::: code-group

```text [Sales]
Placed order-… for a kettle
order-… is cancelled
```

:::

But `RequestPayment` is still in Billing's queue. Start Billing again, and it charges the customer for an order that no longer exists:

::: code-group

```sh [Billing]
npm run dev -w billing
```

:::

::: code-group

```text [Billing]
Waiting for messages. Press Ctrl+C to stop.
Charged $45.00 for order-…
Refunded $45.00 for order-…
```

:::

::: code-group

```text [Shipping]
order-… was paid too late, so it needs a refund
```

:::

The workflow made it right. This is the point of a saga: no transaction spans three services, so when a step can't be prevented, another step undoes it. That's called [compensation](/guide/workflows/compensation).

## Test it without waiting

`testWorkflow()` runs a workflow without a bus, and moves its clock on:

::: code-group

<<< @/../examples/order-fulfilment/shipping/src/shipping-workflow.test.ts [shipping/src/shipping-workflow.test.ts]

:::

```sh
npm test
```

```text
✔ ships an order once it is paid …
✔ refunds a payment that arrives after the order is cancelled …
```

## What you have

The whole shop, in three terminals. The [last page](/tutorial/containers) starts it with one command.

## See also

- [Workflows](/guide/workflows), and how a message [finds its instance](/guide/workflows/handling)
- [Timeouts](/guide/workflows/timeouts)
- [Testing](/guide/testing)
