---
title: Domain-driven design (DDD)
titleTemplate: ':title in TypeScript and Node.js | @node-ts/ddd'
description: What domain-driven design (DDD) is, when it's worth it, and how to do it in TypeScript with aggregates, domain events and a transactional outbox.
---

# Domain-driven design (DDD)

Domain-driven design (DDD) is a way to build software around the rules and the words of the business it's for. This guide teaches the parts that a Node.js developer needs, with one example: an order that protects its own rules.

`@node-ts/ddd` is a small library for the part that's easy to get wrong: saving such an order together with the events it causes. It runs on [@node-ts/bus](/guide/concepts), which delivers those events to other services.

**You don't need DDD, or this library, to use the bus.**

## When DDD is worth it

It pays off where the rules are the hard part: when an order may be cancelled, what happens to a payment that comes too late, who may change what. Much of a system isn't like that. If a handler saves what it's given, or passes it on, a function with [a query in it](/guide/outbox#writing-your-own-data-in-the-transaction) is enough, and the rest of this guide would only be in your way.

## What goes wrong without it

This handler cancels an order. It checks the rule, saves the order and tells the other services:

<<< @/snippets/ddd/plain-handler.ts#handler

It looks right, and its tests pass. But:

- **Two changes at once.** If the payment arrives between the two queries, the order is cancelled although it's paid for, and nobody gives the money back.
- **A lost event.** If the broker is down when the event is sent, the message is tried again. But the order is cancelled by then, so the handler returns, and nobody ever hears of it.
- **The next handler.** Whatever else changes an order needs the same `if`, and has to publish the same event. Nothing says so when one forgets.

With the library, the rule is a method of the order:

<<< @/snippets/ddd/order.ts#cancel

And the handler asks the order:

<<< @/snippets/ddd/order-handlers.ts#cancel

`change()` loads the order, saves it only if nobody else did in the meantime, and stores its events in the same transaction. If the payment was first, the message is handled again, and the order answers that it's too late.

**A plain handler can be enough.** Make it one update, with `and status = 'awaiting-payment'` in it, publish only if that changed a row, and run it [in the outbox's transaction](/guide/outbox#writing-your-own-data-in-the-transaction). Then the first two faults are gone. For one handler with one rule, do that. The library is for when several handlers change the same thing, and the rules would be spread over all of them.

## The words

| In DDD                  | What it means                                                  | In your code                                                                               |
| ----------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| **Ubiquitous language** | The code uses the words that the business uses                 | An order has a `cancel()`, not a `setStatus()`                                             |
| **Bounded context**     | A part of the business with [its own model](#bounded-contexts) | Usually a [service](/guide/splitting-a-system), with its own data. It shares only messages |
| **Aggregate**           | Data that changes together, with the rules that protect it     | [A class](/ddd/aggregates), or [functions](/ddd/functions)                                 |
| **Domain event**        | Something that happened, in the words of one context           | A class that the aggregate records                                                         |
| **Repository**          | What loads and saves an aggregate                              | [`defineRepository()`](/ddd/repositories), with [queries of yours](/ddd/stores)            |
| **Integration event**   | What other contexts are told about something that happened     | [A message](/ddd/integration-events)                                                       |
| **Process manager**     | What coordinates work across aggregates or contexts            | [A workflow](/ddd/workflows)                                                               |

### Bounded contexts

The same word means different things in different parts of a business. Take "order" in a shop:

- **To Sales**, it's lines, a price, and whether it can still be cancelled.
- **To Billing**, it's an amount that has to be paid, or given back.
- **To Shipping**, it's a weight and an address, and it doesn't exist until it's paid for.

One `Order` class for all three would change whenever any of them does, and have fields that most of its users must ignore. So each part has its own, with only what it needs, and that part is a bounded context. All they share is the order's id, and the messages in which they tell each other what happened: Billing publishes `PaymentReceived`, and Sales marks its own order as paid.

The order in this guide is the one of Sales. [Splitting a system into services](/guide/splitting-a-system) helps to find the contexts in yours.

## A first look

Install the library and the bus. It needs Node.js 24 or later:

```sh
npm i @node-ts/ddd @node-ts/bus-core @node-ts/bus-messages
```

This runs in memory. Save it as `order.mts` and run `node order.mts`:

<<< @/snippets/ddd/quick-start.ts

It prints `The order is cancelled`. On a real database, if the order may not be cancelled, or can't be saved, or the event can't be kept, then nothing is saved and nothing is published.

To stay short, `cancel()` throws here if the order is paid for. The order in the rest of the guide records a refusal, as above, and [the next pages](/ddd/aggregates#when-the-answer-is-no) say when to do which.

**What belongs to the order is a class here, and what others are told isn't.** `Order` and the events it records are classes. Messages are made with [`defineEvent()` and `defineCommand()`](/guide/messages#without-a-class), throughout this guide, so that you can tell the two apart: `new OrderCancelled()` is the order's own, and `messages.OrderCancelled()` is for others. Messages that are classes work just as well.

## What the library does

- **Saves an aggregate and its events in one transaction**, so neither is kept without the other.
- **Notices when two people change one aggregate at once**, so neither overwrites the other.
- **Has you decide what to publish for each event.** If you forget one, it doesn't compile.
- **Has tests for your queries**, such as whether they notice two changes at once. You run them on your own database.

It has one optional base class, no decorators and no dependencies, and doesn't need a container. It works with any ORM or driver that can [join the bus' transaction](/guide/outbox-orms).

**Event sourcing is something else.** There, the events are what's stored, and the state is worked out by replaying them. Here, the state is stored, and the events tell others what changed. DDD needs no event sourcing, and this library doesn't do it.

## Where to go next

Follow the [tutorial](/ddd/tutorial) to build this from an empty folder, or read on with [Aggregates and domain events](/ddd/aggregates).

## See also

- [Common mistakes](/ddd/common-mistakes)
- [Upgrading from 0.2](/ddd/upgrading)
- [Splitting a system into services](/guide/splitting-a-system), for finding the bounded contexts
