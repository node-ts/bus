---
title: Saving an aggregate with its events
titleTemplate: 'Repository pattern with a transactional outbox in TypeScript | @node-ts/ddd'
description: The DDD repository pattern in TypeScript. Save an aggregate and publish its domain events in one transaction, so that neither is ever lost.
---

# Saving an aggregate with its events

If an order is saved and its event is lost, it's never shipped. If the event is sent and the order isn't saved, that's worse. A repository keeps both in one database transaction, or neither.

## Define the repository

<<< @/snippets/ddd/order-repository.ts#repository

- `store` has the [queries](/ddd/stores) that load and save an order.
- `publish` says what to tell other services about each domain event, or `'private'` for nothing. If one is missing, it doesn't compile. [Domain and integration events](/ddd/integration-events) says why the two are separate.

The transaction is that of the bus' [outbox](/guide/outbox), so turn it on:

<<< @/snippets/ddd/order-bus.ts#configure

## Change one in a handler

<<< @/snippets/ddd/order-handlers.ts#handlers

`change()` loads the order, calls your function, saves the order and publishes its events. If anything throws, nothing is kept, and the message is [tried again](/guide/recoverability).

**The function can't be async**, so that nothing slow happens between loading and saving. Fetch what it needs first, and pass it in.

An order that's paid for still is when the message is tried again. So have such a message dead-lettered at once, with [`withRecoverability()`](/guide/recoverability#the-default-policy):

<<< @/snippets/ddd/order-bus.ts#unrecoverable

## Add one in a route

Outside a handler, `bus.transaction()` gives the context:

<<< @/snippets/ddd/order-routes.ts#route

Nothing tries a request again, so answer with the error. **Let errors out of `bus.transaction()`**, as here. If you catch one inside it, the transaction is committed as if nothing went wrong.

The client makes up the order's id. If it loses the connection, it can send the same request again, and doesn't get two orders.

## What it refuses

Each of these errors means that nothing was saved or published:

| Error                          | When                                                                           |
| ------------------------------ | ------------------------------------------------------------------------------ |
| `AggregateNotFound`            | `change()` finds none with that id                                             |
| `AggregateAlreadyExists`       | `add()` finds one with that id                                                 |
| `AggregateChangedConcurrently` | Someone else [saved it](/ddd/concurrency) since it was loaded                  |
| `EventNotTranslated`           | An event isn't in `publish`, such as one from code that isn't type checked     |
| `ChangeNotSynchronous`         | The function you gave `change()` returned a promise                            |
| `AggregateIdChanged`           | The function changed the `id`                                                  |
| `AggregateAlreadySaved`        | The aggregate recorded an event after it was saved, so it would have been lost |
| `TransactionMissing`           | The context has no transaction. Add `withOutbox()`                             |

In a handler, the bus tries a message again if a change couldn't be kept, even if the handler catches the error. The text of an error has no id in it, since an id can be personal data and errors are logged. `error.aggregateId` has it.

## See also

- [Stores for Postgres, MongoDB and ORMs](/ddd/stores)
- [Transactional outbox](/guide/outbox)
- [`defineRepository`](/api/ddd/functions/defineRepository) in the API reference
