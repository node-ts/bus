---
title: 1. An aggregate and its rules
titleTemplate: 'DDD tutorial: write an aggregate in TypeScript | @node-ts/ddd'
description: Write an aggregate in TypeScript, an order that protects its own rules and records domain events, and test it without a database.
---

# 1. An aggregate and its rules

An **aggregate** is data that changes together, with the rules that protect it. Here it's an order. On this page you write one and test it, with nothing else around it.

## Set up the project

Add these three files to an empty folder. The tab above each is its path:

::: code-group

<<< @/ddd/tutorial/steps/aggregate/package.json [package.json]

<<< @/../examples/ddd-order/tsconfig.json [tsconfig.json]

<<< @/../examples/ddd-order/.gitignore{sh} [.gitignore]

:::

Then open a terminal there:

```sh
npm install
```

## Write the order

::: code-group

<<< @/../examples/ddd-order/src/order.ts [src/order.ts]

:::

- **Each method is something the business does with an order**, and checks whether it's allowed. Nothing else changes an order, so nothing can get around the rules.
- **`record()` says what happened and what that changes**, in one call. It keeps the other fields as they are.
- **What it records are the order's domain events.** `DomainEvent()` makes a class of each, from its type and its fields.
- **The state is plain data**, which any database can store.
- **Nothing here knows of a database.** You'll add one without changing this file.

`cancel()` does nothing to an order that's cancelled already. A customer may click twice, so the second time has to be harmless.

An order that's paid for can't be cancelled any more. That's ordinary business, so it isn't an error: the order records `CancellationRefused`, and the customer can be told. An order without lines makes no sense, so there `place()` [throws](/ddd/aggregates#when-the-answer-is-no).

## Test the rules

::: code-group

<<< @/../examples/ddd-order/src/order.test.ts [src/order.test.ts]

:::

```sh
npm test
```

```text
✔ an order can be cancelled until it is paid …
✔ a paid order goes ahead …
✔ money for a cancelled order goes back …
✔ an order has to make sense …
```

## What you have

The rules of an order are in one place, and their tests take milliseconds. But the order is gone when the process ends. The [next page](/ddd/tutorial/postgres) saves it.

## See also

- [Aggregates and domain events](/ddd/aggregates), for how large to make one
