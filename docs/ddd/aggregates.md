---
title: Aggregates and domain events
titleTemplate: ':title in TypeScript | @node-ts/ddd'
description: How to write a DDD aggregate in TypeScript. It checks its own rules, records domain events, and imports nothing from your database or message bus.
---

# Aggregates and domain events

An aggregate is data that changes together, with the rules that protect it. This page writes one, the order that the rest of the guide uses. Its rules are:

- an order has at least one line,
- an order that's paid for can't be cancelled, and
- if the money arrives after the order was cancelled, the customer gets it back.

## The state and the events

First, what an order consists of, and what can happen to it:

<<< @/snippets/ddd/order.ts#state

<<< @/snippets/ddd/order.ts#events

- **The state is plain data**, with an `id` that never changes. Whatever your database gives back has to fit it.
- **Events are named in the past tense**, since they've happened. Their `type` tells them apart.
- `constructor(readonly total: number) {}` declares a field and sets it. If you run TypeScript with `node order.ts`, without compiling it, write the field out instead, since Node.js doesn't support the short form.

## The aggregate

It has a method for each thing the business does with an order. The method checks the rules, then calls `record()` with what happened and the new state:

<<< @/snippets/ddd/order.ts#aggregate

`record()` is protected, so these methods are the only way to change an order. A new order comes from `Order.place()`, and `new Order(state)` is for one that was saved before.

**`cancel()` ignores an order that's already cancelled.** Messages can arrive twice, so a repeated request should do nothing rather than fail. A request that breaks a rule throws an error of its own, which a route or a test can recognise:

<<< @/snippets/ddd/order.ts#errors

**The file imports nothing from the bus.** The base class only holds the state and the events, and you can do [without it](/ddd/functions).

## How large to make one

An aggregate is loaded, checked and saved as a whole. So put in it what a rule needs to see at once, and nothing else:

- The lines are part of the order, since its total depends on them.
- The customer isn't. An order has the customer's id. With all of a customer's orders in one aggregate, two of them couldn't change at the same time.

If two things may never disagree, not even for a moment, they belong in one aggregate. If a moment is fine, [make them two](/ddd/workflows).

## Checking single values

A rule about one value, such as a quantity, can go in its type. DDD calls it a **value object**. A function that checks it is enough:

<<< @/snippets/ddd/value-objects.ts#quantity

It's still a number in the database.

## See also

- [Saving an aggregate with its events](/ddd/repositories)
- [Testing](/ddd/testing#an-aggregate), without a database
- [`Aggregate`](/api/ddd/classes/Aggregate) in the API reference
