---
title: Saving an aggregate with its events
titleTemplate: 'Repository pattern with a transactional outbox in TypeScript | @node-ts/ddd'
description: The DDD repository pattern in TypeScript. Save an aggregate and publish its domain events in one transaction, so that neither is ever lost.
---

# Saving an aggregate with its events

If an order is saved and its event is lost, it's never shipped. If the event is sent and the order isn't saved, that's worse. A repository keeps both in one database transaction, or neither.

## Define the repository

Define one for each kind of aggregate, and share it between your handlers and routes:

<<< @/snippets/ddd/order-repository.ts#repository

- `store` has the [queries](/ddd/stores) that load and save an order.
- `publish` says what to tell other services about each domain event, or `'private'` for nothing. If one is missing, it doesn't compile. [Domain and integration events](/ddd/integration-events) says why the two are separate.

The bus' [outbox](/guide/outbox) stores the messages in your database, in the same transaction as the order, and sends them once that's committed. The repository needs it, so turn it on:

<<< @/snippets/ddd/order-bus.ts#configure

## Change one in a handler

<<< @/snippets/ddd/order-handlers.ts#handlers

`change()` loads the order, calls your function, saves the order and publishes its events. If anything throws, nothing is kept, and the message is [tried again](/guide/recoverability).

**The function can't be async**, so that nothing slow happens between loading and saving. Fetch what it needs first, and pass it in.

An order that's paid for can't be cancelled, but that's [no reason to fail](/ddd/aggregates#when-the-answer-is-no): the order records that it refused, and the message is done.

**Await one call before you make the next.** With `Promise.all()`, one that's refused rejects at once. If you catch that, the calls to other repositories may not have ended when the transaction is committed, and their changes can be lost.

## Add one in a route

Outside a handler, `bus.transaction()` gives the context:

<<< @/snippets/ddd/order-routes.ts#route

Nothing tries a request again, so answer with the error. **Let errors out of `bus.transaction()`**, as here. If you catch one of the order's own inside it, the rest of the work is committed.

The client makes up the order's id. If it loses the connection, it can send the same request again, and doesn't get two orders. The answer is then 409, which means that the first one worked, if it's the same order.

## What it refuses

With each of these errors, that change isn't saved and its events aren't published:

| Error                          | When                                                                                                    |
| ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `AggregateNotFound`            | `change()` finds none with that id                                                                      |
| `AggregateAlreadyExists`       | `add()` finds one with that id                                                                          |
| `AggregateChangedConcurrently` | Someone else [saved it](/ddd/concurrency) since it was loaded                                           |
| `AggregateAlreadySaved`        | A method was called after the aggregate was saved. What was saved before stays, and this change is lost |
| `AggregateIdChanged`           | The function changed the `id`                                                                           |
| `ChangeNotSynchronous`         | The function you gave `change()` returned a promise                                                     |
| `TransactionMissing`           | The context has no transaction. Add `withOutbox()`                                                      |
| `FailTransactionMissing`       | `@node-ts/bus-core` is too old for `bus.transaction()` with a repository. Upgrade it                    |

Code that isn't type checked can also get `EventNotTranslated`, `TranslationNotAMessage`, `ChangeResultInvalid` or `StoreResultInvalid`, when your `publish` map, function or store returns something else than it should.

**Let the error out**, and the whole transaction is rolled back. If you catch it, it depends:

- **Ones you may well expect:** after `AggregateNotFound`, `AggregateAlreadyExists` or an error that your aggregate threw, the rest of the work is kept.
- **Any other that `add()` or `change()` throws:** nothing is kept, even if you catch it. In a handler, the message is tried again. `bus.transaction()` rejects with `TransactionRolledBack`.

The text of an error has no id in it, since an id can be personal data and errors are logged. `error.aggregateId` has it.

## See also

- [Stores for Postgres, MongoDB and ORMs](/ddd/stores)
- [Transactional outbox](/guide/outbox)
- [`defineRepository`](/api/ddd/functions/defineRepository) in the API reference
