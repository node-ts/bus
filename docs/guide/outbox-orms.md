---
title: Using an ORM with the outbox
titleTemplate: ':title: Drizzle, Prisma, TypeORM | @node-ts/bus'
description: Save data with Drizzle, Kysely, Knex, TypeORM, MikroORM or Prisma in the same Postgres transaction as the messages a handler sends.
---

# Using an ORM with the outbox

With the [transactional outbox](/guide/outbox) on Postgres, a handler's writes and its messages are committed together, if the writes run on the bus' connection. This page shows how to run an ORM or query builder on it, what goes wrong when one isn't, and what to do with one that can't. For Mongoose, see [MongoDB](/persistence/mongodb#mongoose), and for MySQL, see [Using Drizzle](/persistence/mysql#using-drizzle).

## Which libraries work

All of these do. Each example on this page is run against Postgres by this library's own tests, on the version shown or a later one that's compatible with it, in a handler, a workflow handler and `bus.transaction()`. Mongoose isn't among them.

| Library               | Version | How it joins                     | Its own `transaction()` in a handler      |
| --------------------- | ------- | -------------------------------- | ----------------------------------------- |
| [Drizzle](#drizzle)   | 0.45    | Takes the bus' client            | [Is refused](#a-transaction-of-its-own)   |
| [Kysely](#kysely)     | 0.29    | Takes a pool made of that client | [Is refused](#a-transaction-of-its-own)   |
| [Knex](#knex)         | 3       | `.connection()` on each query    | Throws a `TypeError`                      |
| [TypeORM](#typeorm)   | 1       | A query runner on that client    | Becomes a savepoint                       |
| [MikroORM](#mikroorm) | 7       | A fork of the entity manager     | `em.transactional()` throws a `TypeError` |
| [Prisma 7](#prisma-7) | 7       | A driver adapter on that client  | `$transaction()` becomes a savepoint      |
| [Prisma 8](#prisma-8) | 8       | Takes a stand-in for a client    | `transaction()` becomes a savepoint       |

The examples need [`withOutbox()`](/guide/outbox#turning-it-on), and work the same in workflow handlers and [`bus.transaction()`](#in-bus-transaction).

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

Without the `types`, dates are read in the process' time zone, so they can be a day out, and `flush()` writes them back. Intervals are read as zero. `em.stream()` doesn't work on this entity manager.

## Prisma 7

Prisma runs on the bus' connection through a [driver adapter](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/database-drivers) that wraps its own `@prisma/adapter-pg`:

<<< @/snippets/orms/prisma-7.ts

- Install `pg` at the version `@prisma/adapter-pg` uses, so that `npm ls pg` lists one. With two, the adapter doesn't recognise the pool, and connects to `pg`'s default server instead.
- Making a client takes about a millisecond, and opens no connection.

## Prisma 8

Prisma 8 takes a `pg` client, so give it one whose queries run on the bus' connection. `contract` is your application's own:

<<< @/snippets/orms/prisma-8.ts

This depends on the exact statements that Prisma sends, which it doesn't document, so test a rollback when you upgrade it. The bus [refuses](#a-transaction-of-its-own) any other that would begin or end a transaction, such as one with an isolation level.

## In bus.transaction()

The same function takes the context of `bus.transaction()`, such as in an HTTP API. With Drizzle:

<<< @/snippets/orms/drizzle-transaction.ts#transaction

## What goes wrong

| What you see                                                                                          | Why, and what to do                                                                                                                                                                            |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TransactionStatementRefused`                                                                         | The library began or ended a transaction. See [A transaction of its own](#a-transaction-of-its-own)                                                                                            |
| `TransactionEndedEarly`                                                                               | A `commit` or `rollback` that the bus couldn't refuse. See [the same section](#a-transaction-of-its-own)                                                                                       |
| Writes are missing, although each was reported as saved                                               | Two of the library's own transactions ran at once. See [Transactions at the same time](#transactions-at-the-same-time)                                                                         |
| A row is kept although the handler failed, or is saved twice after a retry                            | The query ran on the library's own pool. Look for one that doesn't use the function above                                                                                                      |
| A handler doesn't find a row it has just written, or waits for a lock for ever                        | The same: one query ran in the transaction and another outside it                                                                                                                              |
| `TransactionNotActive`                                                                                | A query ran after the handler finished. Await every query, and don't keep the library's client for the next message                                                                            |
| `TransactionRolledBack`, although the handler caught the error                                        | A failed statement ends the whole transaction in Postgres. Avoid the failure, such as with `on conflict do nothing`                                                                            |
| `Calling client.query() when the client is already executing a query` is deprecated                   | Queries ran at the same time, such as in `Promise.all`, or in two handlers of one message. They're safe with `pg` 8, which runs them one after the other, so it's no faster than awaiting each |
| Values are read as another type, a table isn't found, or times are in another zone                    | [Your library's connection settings](#connection-settings) don't apply                                                                                                                         |
| Queries fail once the bus has stopped, such as with `Cannot use a pool after calling end on the pool` | `bus.dispose()` closes [a pool that's shared with it](#connection-settings)                                                                                                                    |

To check a setup, throw an error at the end of a handler, and look for what it wrote. There should be nothing.

### A transaction of its own

You don't need one in a handler: everything it writes is in the bus' transaction already. These send a `begin` and `commit` or `rollback` of their own, which would end that transaction:

- `transaction()` in Drizzle and Kysely,
- TypeORM's `transaction()`, `save()` and `remove()`, and Prisma's `$transaction()` and nested writes, unless they're set up as above, and
- `begin`, `commit` and `rollback` that you run yourself.

**The bus refuses them before they run**, with `TransactionStatementRefused`, so the message fails, and nothing it wrote is kept or sent. Catching the error doesn't change that: nothing more runs in the transaction, and the message still fails with it. Take the library's transaction out, and run its queries straight on the function above. Savepoints are allowed, which is what the examples for TypeORM and Prisma use instead.

The bus finds these statements in the text of a query, also after a comment or in a query of several statements. It never refuses one that only contains such a word, so it lets a few through that it can't be sure of, such as a `commit` after a string with a backslash in the same query, or one sent by an object with a `submit` of its own.

It then knows from Postgres' answer that the transaction has ended. The message fails with `TransactionEndedEarly` and is retried, and the bus runs nothing more in it, except for queries that were already sent, such as in the same `Promise.all`. What was committed stays, so the retry writes it again, and the bus logs an error that names the message.

It can't tell from the answer in two cases: when the same query begins another transaction, as `commit and chain` does, and with a `pg` before 8.21 or a `pg-native` before 3.8 in a pool of your own. If the handler then succeeds, so does the message, without an error: what it wrote was committed in two parts, or with the older `pg`, each later write by itself. If the handler fails, the message is retried as above.

**A message can be lost after such a `commit`**, since that also keeps its record in the [inbox](/guide/outbox#the-inbox), and the retry is then skipped as already handled. The bus removes the record, so that only happens if the process stops or the database goes away before it has, or if the connection is lost while Postgres is still running the query. Unless the process stops, the bus logs an error with the message's id.

A procedure or `do` block can't end the transaction: Postgres refuses a `commit` in one with `invalid transaction termination`, and rolls everything back.

### Transactions at the same time

Don't run two of a library's own transactions at once, such as in `Promise.all`. They share one connection, so their savepoints overlap, and one that fails also undoes what the others wrote. **Those can still report success, so the writes are lost without an error.** TypeORM's `transaction()`, Prisma's `$transaction()` and Prisma's nested writes all do this. Await each before you start the next. Plain writes can run at the same time.

For the same reason, only use savepoints for messages with one handler: one that rolls back to a savepoint would undo what another wrote since.

### Connection settings

The queries run on the bus' connection, so what you set on the library's own doesn't apply: its search path (Knex's `searchPath`), role, time zone, statement timeout and type parsers. With another search path, a write can even go to a table of the same name in another schema. Set these on the persistence's `connection`, or give it the pool that your library uses, as its [second argument](/persistence/postgres#configuration).

`bus.dispose()` closes a pool that you give the persistence, so dispose the bus after everything else that uses it. The bus disposes itself on `SIGINT` and `SIGTERM`, unless [your application listens for them](/getting-started/shutting-down#shutting-down-yourself).

## A library that can't join

Some libraries only run on connections of their own. Their writes are then committed before the bus' transaction, so make sure that doing them again is harmless:

- **In a handler**, write first, then send. If the process stops in between, the message is retried, so the write has to be [idempotent](/guide/message-attributes/message-id), such as an upsert with an id from the message.
- **Outside a handler**, nothing retries the work. Rather than write in `bus.transaction()`, send a command, and write in its handler.
- **For a write that can't be repeated**, use SQL with [`postgresTransaction(ctx)`](/guide/outbox#writing-your-own-data-in-the-transaction). Many libraries can give you the SQL of a query without running it.

## See also

- [Transactional outbox](/guide/outbox)
- [Postgres](/persistence/postgres#transactions)
- [`postgresTransaction`](/api/bus-postgres/functions/postgresTransaction) in the API reference
