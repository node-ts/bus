---
title: Common mistakes
titleTemplate: 'Common DDD mistakes with events and transactions | @node-ts/ddd'
description: Common mistakes with DDD, aggregates and domain events in Node.js, from lost events and swallowed errors to aggregates that are too large.
---

# Common mistakes

Most of these work in development, and fail when two things happen at once or a process stops halfway.

## With transactions

- **Catching an error inside a transaction, and committing it.** The rest is then saved without that change. Catch it [around the transaction](/ddd/repositories#let-errors-out).
- **Passing the pool, or the ORM itself, to `change()`.** The order is saved outside your transaction, and stays when that's rolled back. [The stores in this guide](/ddd/stores#postgres) refuse it. Have yours do so too.
- **Catching the error of a query, and going on.** In Postgres, everything in the transaction is lost then, and most libraries don't say so when they commit. [Let it out](/ddd/repositories#let-errors-out).
- **Forgetting to `await` `change()`.** The transaction ends first, so the order is saved outside it, or not at all. Turn on [`no-floating-promises`](https://typescript-eslint.io/rules/no-floating-promises/) in ESLint.
- **Querying on another connection** in a store. It's outside the transaction too. [`storeChecks()`](/ddd/stores#check-it) finds it.
- **Sending an email inside the transaction.** It can't be rolled back. Do it after the commit, or have [the bus](/ddd/integration-events) do it reliably.
- **Changing several aggregates with `Promise.all()`**, and catching its error. Those that haven't been saved by then can be lost. [Await one call before the next](/ddd/repositories#change-one).

## With the model

- **Aggregates that are too large.** A customer with all their orders in it is slow to load, and two orders can't change at once. Refer to others [by their id](/ddd/aggregates#how-large-to-make-one).
- **Rules outside the aggregate.** If a route checks whether an order may be cancelled, the next one forgets to.
- **Errors for what's ordinary business**, such as a cancellation that comes too late. Record [a refusal](/ddd/aggregates#when-the-answer-is-no).
- **`setStatus()` instead of `cancel()`.** Then the caller decides what's allowed, and the event can't say what happened.
- **Repositories for reading.** To show a list of orders, write a query. Aggregates are for changes.

## With the bus

- **Passing `postgresTransaction(ctx)` to a repository without `publish`.** It compiles, and the order is saved, but nobody hears of its events. Give the repository [`publish`](/ddd/integration-events#moving-to-the-bus), and pass `ctx`.
- **Publishing after the transaction.** If the process stops between `await bus.transaction(...)` and `await bus.publish(...)`, the order is saved and nobody hears of it. Let the order record an event, or publish through `ctx`.
- **Calling another service from a handler, and expecting it to be undone.** Only the database is rolled back. Send a message instead, and make the call in its handler.
- **Rules in a [workflow](/ddd/workflows).** It decides what's next, and the aggregate what's allowed.
- **Publishing the whole aggregate.** Others come to depend on every field, and you can't change any. Publish [the few facts](/ddd/integration-events) they need.
- **Sharing the domain in a package.** An `Order` class that Sales and Shipping both use suits neither. [Share the messages](/guide/splitting-a-system#where-the-messages-live) only.

## See also

- [What a repository refuses](/ddd/repositories#what-it-refuses)
- [Concurrent changes and duplicates](/ddd/concurrency)
