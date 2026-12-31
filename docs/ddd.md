---
title: Domain-driven design (DDD)
titleTemplate: ':title in TypeScript and Node.js | @node-ts/ddd'
description: What domain-driven design (DDD) is, when it's worth it, and how to do it in TypeScript with aggregates and domain events, on your own ORM or SQL.
---

# Domain-driven design (DDD)

Domain-driven design (DDD) is a way to build software around the rules and the words of the business it's for. This guide teaches the parts that a Node.js developer needs, with one example: an order that protects its own rules.

`@node-ts/ddd` is a small library for the part that's easy to get wrong: saving such an order when others may be changing it too. It works in the transactions of your own ORM or driver.

**The library doesn't need the bus that the rest of this site is about, and the bus doesn't need DDD.** Together, they also tell other services what happened to an order. [The pages about that](#with-the-bus) are marked, and come last.

## When DDD is worth it

It pays off where the rules are the hard part: when an order may be cancelled, what happens to a payment that comes too late, who may change what. Much of a system isn't like that. If a function saves what it's given, a query is enough, and the rest of this guide would only be in your way.

## What goes wrong without it

This function cancels an order. It checks the rule, saves the order and tells the other services:

<<< @/snippets/ddd/plain-function.ts#function

It looks right, and its tests pass. But:

- **Two changes at once.** If the payment arrives between the two queries, the order is cancelled although it's paid for, and nobody gives the money back.
- **The next function.** Whatever else changes an order needs the same `if`, and has to publish the same event. Nothing says so when one forgets.
- **A lost event.** If the broker is down, the order is cancelled and nobody hears of it. Trying again doesn't help: the order is cancelled by then, so the function returns.

The library solves the first two. The rule becomes a method of the order, which also records what happened:

<<< @/snippets/ddd/order.ts#cancel

And the function asks the order, in a transaction of yours:

<<< @/snippets/ddd/order-repository.ts#change

`change()` loads the order, calls your function, and saves the order only if nobody else did in the meantime. If the payment was first, you get an error instead of a cancelled order. Run it again, and the order answers that it's too late.

**The lost event needs the bus**, or an outbox of your own. An event has to be saved in the same transaction as the order, and sent once that's committed, however often that takes. [@node-ts/bus](/guide/outbox) does that, and also runs a change again if someone else was first.

**A plain function can be enough.** Make it one update, with `and status = 'awaiting-payment'` in it, and see whether that changed a row. Then two changes at once are safe too. For one function with one rule, do that. The library is for when several change the same thing, and the rules would be spread over all of them.

## The words

| In DDD                  | What it means                                                  | In your code                                                                             |
| ----------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| **Ubiquitous language** | The code uses the words that the business uses                 | An order has a `cancel()`, not a `setStatus()`                                           |
| **Bounded context**     | A part of the business with [its own model](#bounded-contexts) | Often a [service](/guide/splitting-a-system), with its own data. It shares only messages |
| **Aggregate**           | Data that changes together, with the rules that protect it     | [A class](/ddd/aggregates), or [functions](/ddd/functions)                               |
| **Domain event**        | Something that happened, in the words of one context           | A class that the aggregate records                                                       |
| **Repository**          | What loads and saves an aggregate                              | [`defineRepository()`](/ddd/repositories), with [queries of yours](/ddd/stores)          |
| **Integration event**   | What other contexts are told about something that happened     | [A message](/ddd/integration-events) of the bus                                          |
| **Process manager**     | What coordinates work across aggregates or contexts            | [A workflow](/ddd/workflows) of the bus                                                  |

### Bounded contexts

The same word means different things in different parts of a business. Take "order" in a shop:

- **To Sales**, it's lines, a price, and whether it can still be cancelled.
- **To Billing**, it's an amount that has to be paid, or given back.
- **To Shipping**, it's a weight and an address, and it doesn't exist until it's paid for.

One `Order` class for all three would change whenever any of them does, and have fields that most of its users must ignore. So each part has its own, with only what it needs, and that part is a bounded context. All they share is the order's id, and the messages in which they tell each other what happened: Billing publishes `PaymentReceived`, and Sales marks its own order as paid.

The order in this guide is the one of Sales. [Splitting a system into services](/guide/splitting-a-system) helps to find the contexts in yours.

## A first look

Install the library. It needs Node.js 24 or later, and this example the `pg` driver too:

```sh
npm i @node-ts/ddd pg
```

Save this as `order.mts`, and run it with the address of a Postgres: `DATABASE_URL=postgres://… node order.mts`

<<< @/snippets/ddd/quick-start.ts

It prints `The order is cancelled`, and the event. If the order may not be cancelled, or can't be saved, nothing is.

To stay short, `cancel()` throws here if the order is paid for. The order in the rest of the guide records a refusal, as above, and [the next page](/ddd/aggregates#when-the-answer-is-no) says when to do which.

## What the library does

- **Notices when two people change one aggregate at once**, so neither overwrites the other.
- **Gives you the events of a change once it's saved**, for a log, an audit table or the bus.
- **Has tests for your queries**, such as whether they notice two changes at once. You run them on your own database.

It has one optional base class, no decorators and no dependencies, and doesn't need a container. It works with any ORM or driver that has transactions.

**Event sourcing is something else.** There, the events are what's stored, and the state is worked out by replaying them. Here, the state is stored, and the events say what changed. DDD needs no event sourcing, and this library doesn't do it.

## With the bus

A bus delivers messages between services. With [@node-ts/bus](/guide/concepts), a message can change an order, and other services hear what happened to it:

<<< @/snippets/ddd/order-handlers.ts#cancel

- **An order and its messages are saved in one transaction**, so neither is kept without the other.
- **You decide what to publish for each event.** If you forget one, it doesn't compile.
- **If someone else changed the order in the meantime, the message is handled again.**

The order and its queries stay the same, so you can start without the bus and [add it later](/ddd/integration-events#moving-to-the-bus). These pages need it:

- [Publishing events](/ddd/integration-events)
- [Several aggregates and workflows](/ddd/workflows)
- [NestJS and other containers](/ddd/containers), for its handlers

## Where to go next

Follow the [tutorial](/ddd/tutorial) to build this from an empty folder, or read on with [Aggregates and domain events](/ddd/aggregates).

## See also

- [Common mistakes](/ddd/common-mistakes)
- [Upgrading from 0.2](/ddd/upgrading)
- [Splitting a system into services](/guide/splitting-a-system), for finding the bounded contexts
