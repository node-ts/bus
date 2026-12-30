---
title: 3. A second service
description: Add a second TypeScript service that handles a command from the first and answers with an event, and see that it can be down without losing messages.
---

# 3. A second service

Billing charges the customer. Sales asks it to with a command, `RequestPayment`, and Billing says when it's done with an event, `PaymentReceived`. The two only share those messages: neither knows where the other runs, or whether it's running at all.

## Declare Billing's messages

::: code-group

<<< @/tutorial/steps/second-service/messages/src/billing.ts [messages/src/billing.ts]

<<< @/tutorial/steps/second-service/messages/src/index.ts{1} [messages/src/index.ts]

:::

Both messages are Billing's. The service that handles a command owns it, because it decides what it can be asked. The service that publishes an event owns that, because it decides what it tells.

## Create Billing

Its settings and `index.ts` are the same as those of Sales, so copy them:

```sh
mkdir -p billing/src
cp sales/tsconfig.json billing/
cp sales/src/env.ts sales/src/index.ts billing/src/
```

The rest is its own. It has another queue and another database schema, so the two services share nothing but the broker:

::: code-group

<<< @/tutorial/steps/second-service/billing/src/request-payment-handler.ts [billing/src/request-payment-handler.ts]

<<< @/tutorial/steps/second-service/billing/src/bus.ts [billing/src/bus.ts]

<<< @/../examples/order-fulfilment/billing/src/transport.ts [billing/src/transport.ts]

<<< @/../examples/order-fulfilment/billing/src/persistence.ts [billing/src/persistence.ts]

<<< @/../examples/order-fulfilment/billing/package.json [billing/package.json]

:::

## Have Sales use it

Sales asks for the payment when it takes an order, and hears when it's made:

::: code-group

<<< @/tutorial/steps/second-service/sales/src/place-order-handler.ts{2,8,10} [sales/src/place-order-handler.ts]

<<< @/tutorial/steps/second-service/sales/src/order-updates.ts [sales/src/order-updates.ts]

<<< @/tutorial/steps/second-service/sales/src/bus.ts{2-3,18,20} [sales/src/bus.ts]

:::

## Run both

Press Ctrl+C in the Sales terminal if it's still running, since its code changed. There's a new service and there are new messages, so install and provision again:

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

Once both are waiting for messages, place an order:

```sh
npm run order
```

::: code-group

```text [Billing]
Waiting for messages. Press Ctrl+C to stop.
Charged 4500 cents for order-…
```

:::

::: code-group

```text [Sales]
Waiting for messages. Press Ctrl+C to stop.
Placed order-… for a kettle
order-… is paid
```

:::

## Take Billing down

Press Ctrl+C in the Billing terminal, and place an order without it:

```sh
npm run order
```

Sales takes the order as if nothing happened:

::: code-group

```text [Sales]
Placed order-… for a kettle
```

:::

If Sales had called Billing over HTTP, this order would have failed. Now start Billing again, and it catches up:

::: code-group

```sh [Billing]
npm run dev -w billing
```

:::

::: code-group

```text [Billing]
Waiting for messages. Press Ctrl+C to stop.
Charged 4500 cents for order-…
```

:::

::: code-group

```text [Sales]
order-… is paid
```

:::

## What you have

Two services that can each be deployed, restarted and scaled without the other. To see that last one, start Billing in one more terminal and place a few orders: the two copies share the queue, and each order is charged by one of them. Stop the extra one again before the next page: there Billing has to fail, and a healthy copy would take some of its messages.

So far everything has worked. On the [next page](/tutorial/failures), it doesn't.

## See also

- [Commands](/guide/messages/commands) and [events](/guide/messages/events)
- [Splitting a system into services](/guide/splitting-a-system)
- [Monitoring and scaling](/guide/scaling-and-monitoring)
