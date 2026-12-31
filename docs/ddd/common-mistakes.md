---
title: Common mistakes
titleTemplate: 'Common DDD mistakes with events and transactions | @node-ts/ddd'
description: Common mistakes with DDD, aggregates and domain events in Node.js, from lost events and swallowed errors to aggregates that are too large.
---

# Common mistakes

Most of these work in development, and fail when two things happen at once or a process stops halfway.

## With transactions

- **Catching an aggregate's own error inside `bus.transaction()`.** The rest of the transaction is then committed, without that change and without an error. Catch it [around the call](/ddd/repositories#add-one-in-a-route).
- **Publishing after the transaction.** If the process stops between `await bus.transaction(...)` and `await bus.publish(...)`, the order is saved and nobody hears of it. Let the order record an event, or publish through `ctx`.
- **Changing several aggregates with `Promise.all()`**, and catching its error. Those that haven't been saved by then can be lost. [Await one call before the next](/ddd/repositories#change-one-in-a-handler).
- **Querying on a connection of your own** in a store or a handler. It's outside the transaction, so it's kept when the message fails. [`storeChecks()`](/ddd/stores#check-it) finds it in a store.
- **Calling another service from a handler, and expecting it to be undone.** Only the database is rolled back. Send a message instead, and make the call in its handler.

## With the model

- **Aggregates that are too large.** A customer with all their orders in it is slow to load, and two orders can't change at once. Refer to others [by their id](/ddd/aggregates#how-large-to-make-one).
- **Rules outside the aggregate.** If a route checks whether an order may be cancelled, the next handler forgets to. The same goes for [workflows](/ddd/workflows).
- **Errors for what's ordinary business.** A cancellation that comes too late then ends up in the dead letter queue. Record [a refusal](/ddd/aggregates#when-the-answer-is-no).
- **`setStatus()` instead of `cancel()`.** Then the caller decides what's allowed, and the event can't say what happened.
- **Repositories for reading.** To show a list of orders, write a query. Aggregates are for changes.

## Between services

- **Publishing the whole aggregate.** Others come to depend on every field, and you can't change any. Publish [the few facts](/ddd/integration-events) they need.
- **Sharing the domain in a package.** An `Order` class that Sales and Shipping both use suits neither. [Share the messages](/guide/splitting-a-system#where-the-messages-live) only.

## See also

- [What a repository refuses](/ddd/repositories#what-it-refuses)
- [Concurrent changes and duplicates](/ddd/concurrency)
