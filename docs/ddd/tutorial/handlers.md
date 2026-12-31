---
title: 2. On the bus
description: Change a DDD aggregate from a message handler, and turn its domain events into integration events that other services get.
---

# 2. On the bus

Other services don't call the order's methods. They send a **message**, and hear about the result in another. On this page a message cancels an order, and a second service emails the customer. It all runs in memory.

## Declare the messages

::: code-group

<<< @/../examples/ddd-order/src/messages.ts [src/messages.ts]

:::

A **command**, such as `CancelOrder`, asks for something. An **event** says that something happened. Its name is how it's delivered, so each has a different one.

There's an `OrderCancelled` in `order.ts` too. That one belongs to the order, and has the reason. This one is a promise to other services, so it only has what they need. They're called a [domain event and an integration event](/ddd/integration-events).

## Connect the two

The **repository** loads and saves orders. Its `publish` map says what to tell others about each domain event:

::: code-group

<<< @/../examples/ddd-order/src/order-repository.ts [src/order-repository.ts]

<<< @/../examples/ddd-order/src/cancel-order-handler.ts [src/cancel-order-handler.ts]

<<< @/../examples/ddd-order/src/email-handlers.ts [src/email-handlers.ts]

:::

If you leave an event out of the map, it doesn't compile. The handler has one line: `change()` loads the order, cancels it, saves it and publishes what happened.

## Test the handler

A handler is a function, so a test calls it. `inMemoryStore()` stands in for the database:

::: code-group

<<< @/../examples/ddd-order/src/cancel-order-handler.test.ts [src/cancel-order-handler.test.ts]

:::

```sh
npm test
```

```text
✔ others hear that an order is cancelled …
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
