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

`transactionDb()`, `transactionPrisma()` and `transactionManager()` join the bus' transaction. Copy the one you need from [Using an ORM with the outbox](/guide/outbox-orms), which has other libraries too.

On MySQL and MariaDB, write the same three queries with [`mysqlTransaction(ctx)`](/persistence/mysql#transactions), and [check them](#check-it).

## MongoDB

MongoDB needs [a replica set](/persistence/mongodb#transactions) for its transactions:

<<< @/snippets/ddd/mongodb-order-store.ts#store

## The rules for a store

- **Run every query in the transaction of `ctx`.** One on a connection of your own is kept even if the message fails.
- **`load()` returns the state as it was saved**, with `undefined` if there's none. Look out for `null` where the state has no field, and for dates that come back as text.
- **`insert()` returns `false` if the id is taken**, and doesn't throw.
- **`update()` compares the version in the same statement that saves.** It returns `false` if the version is no longer `from`, and has written nothing then. Reading it first and saving after leaves a gap.
- **The database keeps ids unique**, with a primary key or a unique index. Looking for the id before you insert leaves a gap too.
- **The version is a number.** `pg` returns a `bigint` column as text, so use an `integer`.

If many messages change one order, `load()` can lock its row with `for update`. The others then wait for their turn, and don't fail and try again.

## Check it

Some of these mistakes only show when two things happen at once. `storeChecks()` looks for them on your own database, with any test runner:

<<< @/snippets/ddd/order-testing.ts#store

Fill in every optional field in `create`, and change every field in `change`, so that a column you forget is noticed. `bus` is one with your persistence and `withOutbox()`. The orders it makes stay in the database, so use one for tests.

## See also

- [Concurrent changes and duplicates](/ddd/concurrency)
- [`AggregateStore`](/api/ddd/interfaces/AggregateStore) and [`storeChecks`](/api/ddd/functions/storeChecks) in the API reference
