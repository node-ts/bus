---
title: 2. On the bus
titleTemplate: 'DDD tutorial: domain events on a message bus | @node-ts/ddd'
description: Change a DDD aggregate from a message handler, and turn its domain events into integration events that other services get.
---

# 2. On the bus

Other services don't call the order's methods. They send a **message**, and hear about the result in another. On this page a message cancels an order, and another service emails the customer. It all runs in memory.

## Declare the messages

::: code-group

<<< @/../examples/ddd-order/src/messages.ts [src/messages.ts]

:::

A **command**, such as `CancelOrder`, asks for something. An **event** says that something happened. The bus delivers a message by its name, so no two may share one. It starts with the service that owns the message: this one is Sales, and Billing tells it when a payment arrives.

There's an `OrderCancelled` in `order.ts` too. That one belongs to the order, and has the reason. This one is a promise to other services, so it only has what they need. They're called a [domain event and an integration event](/ddd/integration-events).

## Connect the two

The **repository** loads and saves orders. Its `publish` map says what to tell others about each domain event:

::: code-group

<<< @/../examples/ddd-order/src/order-repository.ts [src/order-repository.ts]

<<< @/../examples/ddd-order/src/order-handlers.ts [src/order-handlers.ts]

<<< @/../examples/ddd-order/src/other-services.ts [src/other-services.ts]

:::

If you leave an event out of the map, it doesn't compile. Each handler has one line: `change()` loads the order, calls your function, saves the order and publishes what happened.

`other-services.ts` stands in for a service that emails the customer, and for Billing. They'd be processes of their own, but here they run in the same one, so that you have only one to start.

## Test a handler

A handler is a function, so a test calls it. `inMemoryStore()` stands in for the database:

::: code-group

<<< @/../examples/ddd-order/src/order-handlers.test.ts [src/order-handlers.test.ts]

:::

```sh
npm test
```

```text
✔ others hear that an order is cancelled …
✔ others hear that a paid order goes ahead …
```

## Run it

::: code-group

<<< @/ddd/tutorial/steps/handlers/src/bus.ts [src/bus.ts]

<<< @/../examples/ddd-order/src/index.ts [src/index.ts]

:::

`bus.ts` puts the parts together. `index.ts` runs them, then places an order and cancels it, as a web shop would:

::: code-group

```sh [Shop]
npm run dev
```

:::

::: code-group

```text [Shop]
Waiting for messages. Press Ctrl+C to stop.
Email: thanks for order …, that's 9000 cents
Email: order … is cancelled
```

:::

Press Ctrl+C in the Shop terminal to stop it.

## What you have

An order that messages can change, and that tells others what happened. It's still only in memory. The [next page](/ddd/tutorial/postgres) saves it.

## See also

- [Saving an aggregate with its events](/ddd/repositories)
- [Handling messages](/getting-started/handling-messages)
