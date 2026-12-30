---
title: Using an ORM with the outbox
description: Save data with Drizzle, Kysely, Knex, TypeORM, MikroORM or Prisma in the same Postgres transaction as the messages a handler sends.
---

# Using an ORM with the outbox

With the [transactional outbox](/guide/outbox) on Postgres, a handler's writes and its messages are committed together, if the writes run on the bus' connection. This page shows how to run an ORM or query builder on it, what goes wrong when one isn't, and what to do with one that can't. For Mongoose, see [MongoDB](/persistence/mongodb#mongoose).

## Which libraries work

All of these do. Each example on this page is run against Postgres by this library's own tests, with the version shown, in a handler, a workflow handler and `bus.transaction()`.

| Library               | Tested with | How it joins                     | Its own `transaction()` in a handler      |
| --------------------- | ----------- | -------------------------------- | ----------------------------------------- |
| [Drizzle](#drizzle)   | 0.45        | Takes the bus' client            | Throws `TransactionOwnedByBus`            |
| [Kysely](#kysely)     | 0.29        | Takes a pool made of that client | Throws `TransactionOwnedByBus`            |
| [Knex](#knex)         | 3.3         | `.connection()` on each query    | Throws a `TypeError`                      |
| [TypeORM](#typeorm)   | 1.1         | A query runner on that client    | Becomes a savepoint                       |
| [MikroORM](#mikroorm) | 7.2         | A fork of the entity manager     | `em.transactional()` throws a `TypeError` |
| [Prisma 7](#prisma-7) | 7.10        | A driver adapter on that client  | `$transaction()` becomes a savepoint      |
| [Prisma 8](#prisma-8) | 8.0         | Takes a stand-in for a client    | `transaction()` becomes a savepoint       |

You don't need a transaction of your own in a handler: everything it writes is in the bus' already. The examples need [`withOutbox()`](/guide/outbox#turning-it-on), and work the same in workflow handlers and [`bus.transaction()`](#in-bus-transaction).

## Drizzle

Pass the bus' client to `drizzle()`. Its types ask for a whole client, but it only uses `query`:

<<< @/snippets/orms/drizzle.ts

## Kysely

Give the dialect a pool that only has the bus' connection:

<<< @/snippets/orms/kysely.ts

## Knex

Pass the bus' client to each query:

<<< @/snippets/orms/knex.ts

A query without `.connection()` still works, but runs on Knex's own pool. If you create Knex without a `connection`, as in `knex({ client: 'pg' })`, such a query fails instead.

## TypeORM

`dataSource` is your application's own, already initialized:

<<< @/snippets/orms/typeorm.ts

Use this manager, or `manager.getRepository()`, for every query. Repositories you inject or get from `dataSource` use TypeORM's own pool.

## MikroORM

`orm` is your application's own. Install `kysely` at the version that `npm ls kysely` shows for MikroORM:

<<< @/snippets/orms/mikro-orm.ts

Without the `types`, dates are read in the process' time zone, so they can be a day out, intervals are read as zero, and `flush()` writes them back. `em.stream()` doesn't work on this entity manager.

## Prisma 7

Prisma runs on the bus' connection through a [driver adapter](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/database-drivers) that wraps its own `@prisma/adapter-pg`:

<<< @/snippets/orms/prisma-7.ts

- Install `pg` at the version `@prisma/adapter-pg` uses, so that `npm ls pg` lists one. With two, the adapter doesn't recognise the pool, and connects to `pg`'s default server instead.
- Making a client takes about a millisecond, and opens no connection.

## Prisma 8

Prisma 8 takes a `pg` client, so give it one whose queries run on the bus' connection. `contract` is your application's own:

<<< @/snippets/orms/prisma-8.ts

This depends on the exact statements that Prisma sends, which it doesn't document, so test a rollback when you upgrade it. If one changes, the handler fails with `TransactionOwnedByBus` rather than committing early.

## In bus.transaction()

The same function takes the context of `bus.transaction()`, such as in an HTTP API. With Drizzle:

<<< @/snippets/orms/drizzle-transaction.ts#transaction

## What goes wrong

| What you see                                                                        | Why, and what to do                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TransactionOwnedByBus`, often as the `cause` of the library's own error            | The library began or committed a transaction. That would commit the handler's work before its messages are stored. Take out its `transaction()`, and check the setup above: TypeORM's `save()` and Prisma's nested writes begin one too |
| A row is kept although the handler failed, or is saved twice after a retry          | The query ran on the library's own pool. Look for one that doesn't use the function above                                                                                                                                               |
| A handler doesn't find a row it has just written, or waits for a lock for ever      | The same: one query ran in the transaction and another outside it                                                                                                                                                                       |
| `TransactionNotActive`                                                              | A query ran after the handler finished. Await every query, and don't keep the library's client for the next message                                                                                                                     |
| `TransactionRolledBack`, although the handler caught the error                      | A failed statement ends the whole transaction in Postgres. Avoid the failure, such as with `on conflict do nothing`                                                                                                                     |
| `Calling client.query() when the client is already executing a query` is deprecated | Queries ran at the same time, such as in `Promise.all`, or in two handlers of one message. They're safe with `pg` 8, which runs them one after the other, so it's no faster than awaiting each                                          |
| Values are read as another type than in the rest of your application                | Your own pool has type parsers. Give the persistence that pool, as its [second argument](/persistence/postgres#configuration)                                                                                                           |

To check a setup, throw an error at the end of a handler, and look for what it wrote. There should be nothing.

Savepoints are for messages with one handler. The handlers of a message share the connection, so one that rolls back to a savepoint would undo what another wrote since. For the same reason, don't run two of a library's transactions at once.

## A library that can't join

Some libraries only run on connections of their own. Their writes are then committed before the bus' transaction, so make sure that doing them again is harmless:

- **In a handler**, write first, then send. If the process stops in between, the message is retried, so the write has to be [idempotent](/guide/message-attributes/message-id), such as an upsert with an id from the message.
- **Outside a handler**, nothing retries the work. Rather than write in `bus.transaction()`, send a command, and write in its handler.
- **For a write that can't be repeated**, use SQL with [`postgresTransaction(ctx)`](/guide/outbox#writing-your-own-data-in-the-transaction). Many libraries can give you the SQL of a query without running it.

## See also

- [Transactional outbox](/guide/outbox)
- [Postgres](/persistence/postgres#transactions)
- [`postgresTransaction`](/api/bus-postgres/functions/postgresTransaction) and [`TransactionOwnedByBus`](/api/bus-postgres/classes/TransactionOwnedByBus) in the API reference
