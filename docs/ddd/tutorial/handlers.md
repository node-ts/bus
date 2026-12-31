---
title: 3. On the bus
titleTemplate: 'DDD tutorial: domain events on a message bus | @node-ts/ddd'
description: Change a DDD aggregate from a message handler, and publish its domain events to other services, in the transaction that saves it.
---

# 3. On the bus

If you email the customer after an order is saved, and the process stops in between, nobody ever does. On this page [@node-ts/bus](/guide/concepts) saves what has to be sent in the same transaction as the order, and delivers it after that. Other services send it a **message** to cancel an order, and hear about the result in another.

## Install the bus

The highlighted lines are the ones that changed:

::: code-group

<<< @/../examples/ddd-order/package.json{15-17} [package.json]

:::

```sh
npm install
```

## Declare the messages

::: code-group

<<< @/../examples/ddd-order/src/messages.ts [src/messages.ts]

:::

A **command**, such as `CancelOrder`, asks for something. An **event** says that something happened. The bus delivers a message by its name, so no two may share one. It starts with the service that owns the message: this one is Sales, and Billing tells it when a payment arrives.

There's an `OrderCancelled` in `order.ts` too. That one belongs to the order, and has the reason. This one is a promise to other services, so it only has what they need. They're called a [domain event and an integration event](/ddd/integration-events#domain-and-integration-events).

## Connect the two

The repository now has a `publish` map, which says what to tell others about each domain event:

::: code-group

<<< @/../examples/ddd-order/src/order-repository.ts{1-7,9-28} [src/order-repository.ts]

<<< @/../examples/ddd-order/src/order-handlers.ts [src/order-handlers.ts]

<<< @/../examples/ddd-order/src/other-services.ts [src/other-services.ts]

:::

If you leave an event out of the map, it doesn't compile. Each handler has one line: `change()` loads the order, calls your function, saves the order and publishes what happened. It gets the handler's `ctx` instead of a client, since the bus opens the transaction.

`other-services.ts` stands in for a service that emails the customer, and for Billing. They'd be processes of their own, but here they run in the same one, so that you have only one to start.

## Test a handler

A handler is a function, so a test calls it. `inMemoryStore()` stands in for the database:

::: code-group

<<< @/../examples/ddd-order/src/order-handlers.test.ts [src/order-handlers.test.ts]

:::

## Run it

::: code-group

<<< @/../examples/ddd-order/src/bus.ts [src/bus.ts]

<<< @/../examples/ddd-order/src/index.ts{2-3,6-8,10-15,18} [src/index.ts]

<<< @/../examples/ddd-order/src/two-at-once.ts{1,4-5,8-10,12-15,18-25,27-32} [src/two-at-once.ts]

:::

`bus.ts` puts the parts together. `contextStore()` runs your three queries in the transaction of the bus, so the store stays as it is. The other two do the same as before, but with messages.

```sh
npm test
```

```text
✔ others hear that an order is cancelled …
✔ others hear that a paid order goes ahead …
```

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

## Two changes at once

Once more, a payment and a cancellation arrive at the same moment:

::: code-group

```sh [Shop]
npm run build && node dist/two-at-once.js
```

:::

::: code-group

```text [Shop]
Waiting for messages. Press Ctrl+C to stop.
Email: thanks for order …, that's 9000 cents
@node-ts/bus-core:service-bus Message was unsuccessfully handled {
  messageName: 'sales/cancel-order',
  failedAttempts: 1,
…Order was saved by someone else since it was loaded…
Email: order … is paid for, so it goes ahead
```

:::

The payment was saved first, so nothing of the cancellation was, as on the last page. But this time you didn't have to run it again: the bus handled the message once more a moment later, and the order refused.

Press Ctrl+C in the Shop terminal, and remove the database:

```sh
docker compose down --volumes
```

## What you have

- **The rules are in one file**, which knows nothing of messages or databases, and never changed.
- **An order and its messages are saved together.** If the process stops halfway, the message is handled again. If it stops after the order was saved, the messages were saved with it, and are sent when a service starts again.
- **Two changes at once can't overwrite each other**, and the bus handles the second again.

## See also

- [Publishing events](/ddd/integration-events)
- [Several aggregates and workflows](/ddd/workflows), for what to do when nobody pays
- [Handling messages](/getting-started/handling-messages)
