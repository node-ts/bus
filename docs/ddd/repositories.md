---
title: Saving an aggregate
titleTemplate: 'Repository pattern in TypeScript, on your own ORM or SQL | @node-ts/ddd'
description: The DDD repository pattern in TypeScript. Load, change and save an aggregate in your own database transaction, without overwriting what someone else changed.
---

# Saving an aggregate

A repository loads an aggregate, has you change it, and saves it. It does so in a transaction that you opened, with your own ORM or driver. This page needs no bus. [Publishing events](/ddd/integration-events) adds it.

## Define the repository

Define one for each kind of aggregate, and share it in your application:

<<< @/snippets/ddd/order-repository.ts#repository

`store` has the [queries](/ddd/stores) that load and save an order.

## Change one

Open a transaction as you always do, and pass it on:

<<< @/snippets/ddd/order-repository.ts#change

`change()` loads the order, calls your function, and saves the order if nobody else did in the meantime. What you pass goes to your store as it is, so it's whatever your library runs the queries of a transaction on:

| With          | Pass                                                         |
| ------------- | ------------------------------------------------------------ |
| `pg`          | The client, after `begin`                                    |
| Drizzle, Knex | The `tx` or `trx` that `transaction()` gives your function   |
| Prisma        | The `tx` that `$transaction()` gives your function           |
| TypeORM       | The `EntityManager` that `transaction()` gives your function |
| MongoDB       | The session                                                  |

**Never pass a pool, or the ORM itself.** The order would be saved outside your transaction. [Our stores](/ddd/stores#postgres) refuse it, and so does the repository if it's a pool of `pg`.

**If a change does nothing, nothing is written.** If it records no event and leaves the state as it was, the order keeps its version, so a repeated request isn't in anyone's way.

`pg` has no function for a transaction, and there's more to one than `begin` and `commit`. This is the `inTransaction()` of this guide. An ORM has its own, so use that instead:

<<< @/snippets/ddd/in-transaction.ts

Listen to the pool as well, with `pool.on('error', …)`. If a connection is lost while nobody uses it, `pg` says so there, and without a listener the process ends.

**The function you give `change()` can't be async**, so that nothing slow happens between loading and saving. Fetch what it needs first, and pass it in.

**Await one call before you make the next.** Calls to one repository wait for each other, but those to two don't. If one fails and you catch the error of a `Promise.all()`, the others may still be running when you commit.

## Add one

`add()` saves a new one. In a route, that looks like this:

<<< @/snippets/ddd/order-routes.ts#route

The client makes up the order's id. If it loses the connection, it can send the same request again, and doesn't get two orders. The answer is then 409, which means that the first one worked, if it's the same order.

## Answer a refusal

If the order [refuses](/ddd/aggregates#when-the-answer-is-no), that's one of its events:

<<< @/snippets/ddd/order-routes.ts#cancel

[`tryAgain()`](/ddd/concurrency#two-changes-at-once) runs the transaction again if someone else changed the order at that moment.

## What happened

`change()` and `add()` return the events that the order recorded, with its state. To keep a history, save them in the same transaction:

<<< @/snippets/ddd/order-repository.ts#audit

**Anything outside the database has to wait for the commit**, such as an email. Before that, the order can still be rolled back. After it, your process can stop before it's done, and then nobody hears of the event. If that's a problem, [use the bus](/ddd/integration-events), which saves what has to be sent with the order.

## What it refuses

With each of these errors, that change isn't saved:

| Error                          | When                                                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `AggregateNotFound`            | `change()` finds none with that id                                                                                                       |
| `AggregateAlreadyExists`       | `add()` finds one with that id                                                                                                           |
| `AggregateChangedConcurrently` | Someone else [saved it](/ddd/concurrency) since it was loaded                                                                            |
| `AggregateAlreadySaved`        | A method was called after the aggregate was saved. What was saved before stays, and this change is lost                                  |
| `AggregateIdChanged`           | A change has another `id`                                                                                                                |
| `ChangeNotSynchronous`         | The function you gave `change()` returned a promise                                                                                      |
| `TransactionMissing`           | You passed no transaction, or a pool. With `publish`, the bus needs `withOutbox()`                                                       |
| `PublishMissing`               | You passed the context of the bus to a repository without `publish`, whose events would be lost. [Add it](/ddd/integration-events)       |
| `FailTransactionMissing`       | The repository has `publish`, and the context can't roll back. Upgrade `@node-ts/bus-core`, or leave out `publish` to save without a bus |

Code that isn't type checked can also get `ChangeResultInvalid`, `StoreResultInvalid`, `EventNotTranslated` or `TranslationNotAMessage`, when your function, store or `publish` map returns something else than it should.

The text of an error has no id in it, since an id can be personal data and errors are logged. `error.aggregateId` has it.

## Let errors out

**Let every error out of your transaction, so that it's rolled back**, and catch it around that, as the route above does. The library can't roll back a transaction that's yours. If you catch an error inside and commit, the rest of the work is saved without that change:

- After `AggregateNotFound`, `AggregateAlreadyExists`, `AggregateChangedConcurrently` or an error of the aggregate's own, that's all. Nothing of the change was written, so it's safe if it's what you want.
- **After an error of your store or database, don't go on.** In Postgres, one failed query undoes the whole transaction, and most libraries commit it without an error, so everything in it is lost. `inTransaction()` above throws then. Elsewhere, part of the change may have been written.

[On the bus](/ddd/integration-events#when-something-fails), that's done for you.

## See also

- [Stores for Postgres, MongoDB and ORMs](/ddd/stores)
- [Concurrent changes](/ddd/concurrency)
- [`defineRepository`](/api/ddd/functions/defineRepository) in the API reference
