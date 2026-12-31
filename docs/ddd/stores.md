---
title: Stores for Postgres, MongoDB and ORMs
titleTemplate: 'DDD repositories with Prisma, Drizzle, TypeORM, pg and MongoDB | @node-ts/ddd'
description: Save DDD aggregates with Prisma, Drizzle, TypeORM, plain SQL or MongoDB. Copy a store of three queries, and check it on your own database.
---

# Stores for Postgres, MongoDB and ORMs

A store has the three queries that load and save one kind of aggregate. You write it, so the table can look as you like. These save the [order](/ddd/aggregates), and are tested in the library's own CI.

## Postgres

Every column is yours. Only `version` is for the library:

<<< @/snippets/ddd/orders.sql

::: code-group

<<< @/snippets/ddd/order-store.ts [pg]

<<< @/snippets/orms/ddd/drizzle.ts [Drizzle]

<<< @/snippets/orms/ddd/prisma-7.ts [Prisma 7]

<<< @/snippets/orms/ddd/typeorm.ts [TypeORM]

:::

The first argument of each method is what you gave [`change()`](/ddd/repositories#change-one). Its type is the second one of `AggregateStore`, so the compiler knows your transaction. With another library or database, write the same three queries, and [check them](#check-it).

**Each store refuses what isn't a transaction**, since the order would be saved outside yours:

| With             | How                                                                                                   |
| ---------------- | ----------------------------------------------------------------------------------------------------- |
| `pg`, Drizzle    | A pool, or the `db` on one, doesn't compile. The repository refuses it too, with `TransactionMissing` |
| Prisma           | The client itself doesn't compile. Nothing tells the two apart when it runs, so don't cast it         |
| TypeORM, MongoDB | The types are the same, so the store checks that a transaction is open                                |
| Knex, Kysely     | Use their own types, `Knex.Transaction` and `Transaction`, in your store                              |

None of them notices a `pg` client on which nobody ran `begin`.

On the bus, the same store does: [`busStore()`](/ddd/integration-events#putting-it-together) has it use the bus' transaction. Don't pass that transaction to `change()` yourself, or [no events are published](/ddd/integration-events#moving-to-the-bus).

## MongoDB

MongoDB needs a replica set for its transactions, which can have a single server. Pass the session of `session.withTransaction()`:

<<< @/snippets/ddd/mongodb-order-store.ts#store

## The rules for a store

- **Run every query in the transaction you're given.** One on another connection, such as the pool's, is kept even if the rest is rolled back.
- **`load()` returns the state as it was saved**, with `undefined` if there's none. Look out for `null` where the state has no field, and for dates that come back as text.
- **`insert()` returns `false` if the id is taken**, and doesn't throw.
- **`update()` compares the version in the same statement that saves.** It returns `false` if the version is no longer `from`, and has written nothing then. Reading it first and saving after leaves a gap.
- **The database keeps ids unique**, with a primary key or a unique index. Looking for the id before you insert leaves a gap too.
- **The version is a number.** `pg` returns a `bigint` column as text, so use an `integer`.

If many people change one order at once, `load()` can lock its row with `for update`. The others then wait for their turn, and don't fail and try again.

## Check it

Some of these mistakes only show when two things happen at once. `storeChecks()` looks for them on your own database, with any test runner:

<<< @/snippets/ddd/order-testing.ts#store

Fill in every optional field in `create`, and change every field in `change`, so that a column you forget is noticed. `transaction` runs its work in a transaction of its own, such as `work => db.transaction(work)` with Drizzle. The orders it makes stay in the database, so use one for tests.

## See also

- [Concurrent changes and duplicates](/ddd/concurrency)
- [`AggregateStore`](/api/ddd/interfaces/AggregateStore) and [`storeChecks`](/api/ddd/functions/storeChecks) in the API reference
