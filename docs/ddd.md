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

It pays off where the rules are the hard part: when an order may be cancelled, what happens to a payment that comes too late, who may change what. Without DDD, such rules end up in routes, handlers and queries, and each has to repeat them. With it, they're in one place.

Much of a system isn't like that. If a handler saves what it's given, or passes it on, a function with [a query in it](/guide/outbox#writing-your-own-data-in-the-transaction) is enough, and the rest of this guide would only be in your way. Use DDD for the part of a system that needs it.

## The words

| In DDD                  | What it means                                                                        | In your code                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| **Ubiquitous language** | The code uses the words that the business uses                                       | An order has a `cancel()`, not a `setStatus()`                                             |
| **Bounded context**     | A part of the business with its own model. An "order" in Sales isn't one in Shipping | Usually a [service](/guide/splitting-a-system), with its own data. It shares only messages |
| **Aggregate**           | Data that changes together, with the rules that protect it                           | [A class](/ddd/aggregates), or [functions](/ddd/functions)                                 |
| **Domain event**        | Something that happened, in the words of one context                                 | A class that the aggregate records                                                         |
| **Repository**          | What loads and saves an aggregate                                                    | [`defineRepository()`](/ddd/repositories), with [queries of yours](/ddd/stores)            |
| **Integration event**   | Something that happened, as other contexts are told                                  | [A message](/ddd/integration-events)                                                       |
| **Process manager**     | What coordinates work across aggregates or contexts                                  | [A workflow](/ddd/workflows)                                                               |

## A first look

Install the library and the bus. It needs Node.js 24 or later:

```sh
npm i @node-ts/ddd @node-ts/bus-core @node-ts/bus-messages
```

This runs in memory. Save it as `order.mts` and run `node order.mts`:

<<< @/snippets/ddd/quick-start.ts

If the order may not be cancelled, or can't be saved, or the event can't be kept, then nothing is saved and nothing is published.

## What the library does

- **Saves an aggregate and its events in one transaction**, so neither is kept without the other.
- **Notices when two people change one aggregate at once**, so neither overwrites the other.
- **Has you decide what to publish for each event.** If you forget one, it doesn't compile.
- **Checks your queries**, on your own database.

It has one optional base class, no decorators and no dependencies, and doesn't need a container. It works with any ORM or driver that can [join the bus' transaction](/guide/outbox-orms).

**Event sourcing is something else.** There, the events are what's stored, and the state is worked out by replaying them. Here, the state is stored, and the events tell others what changed. DDD needs no event sourcing, and this library doesn't do it.

## Where to go next

Follow the [tutorial](/ddd/tutorial) to build this from an empty folder, or read on with [Aggregates and domain events](/ddd/aggregates).

## See also

- [Common mistakes](/ddd/common-mistakes)
- [Upgrading from 0.2](/ddd/upgrading)
- [Splitting a system into services](/guide/splitting-a-system), for finding the bounded contexts
