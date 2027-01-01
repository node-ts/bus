---
title: Postgres
titleTemplate: 'Sagas and the outbox pattern in :title | @node-ts/bus'
description: Store sagas, delayed messages and the transactional outbox in Postgres with @node-ts/bus-postgres.
---

# Postgres

`@node-ts/bus-postgres` stores workflow state, messages sent with [delayed delivery](/guide/delayed-delivery) and those of the [transactional outbox](/guide/outbox) in [PostgreSQL](https://www.postgresql.org/). This page covers installing, configuring and provisioning it. The package also has a transport that keeps the bus' queues in Postgres: see [Postgres transport](/transports/postgres).

<PackageBadge pkg="bus-postgres" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-postgres @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-postgres @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-postgres @node-ts/bus-core
```

:::

Create a `PostgresPersistence` and pass it to the bus configuration:

<<< @/snippets/postgres.ts

`messageTypes` is [generated from your messages](/guide/serializers#generated-message-types). This workflow needs it because its messages and state have a `Date`, which JSON can't restore. One with only JSON fields doesn't.

## Configuration

| Option       | Description                                                                                                                                                                                    |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `connection` | The [pg `Pool`](https://node-postgres.com/apis/pool) settings, such as `connectionString` and `max`.                                                                                           |
| `schemaName` | The schema of the workflow tables, such as `workflows`. Provisioning creates it if it doesn't exist. The name is quoted, so it's case-sensitive and used exactly as given. `public` works too. |

To share a pool with the rest of your application, pass your `Pool` as the second constructor argument. Give it an `error` listener, such as `pool.on('error', error => logger.warn(error.message))`: `pg` emits `error` when an idle connection is lost, as in a restart or failover, and without a listener that ends the process. Turn on [TCP keepalive](#when-the-database-stops-answering) for it too.

`bus.dispose()` closes the pool, so dispose the bus after everything else that uses it. The bus disposes itself on `SIGINT` and `SIGTERM`, unless [your application listens for them](/getting-started/shutting-down#shutting-down-yourself).

### Settings of a shared pool {#session-settings}

The bus' own statements work the same whatever type parsers your application sets on `pg` or its pool. Only `pg-native` still applies them to those, so don't change how it reads JSON, numbers and booleans.

If your application releases a connection with a transaction open, the bus rolls that back before it uses the connection, and logs a warning. Otherwise what the bus writes would be lost with that transaction. It needs `pg` 8.21 or later, which knows whether one is open without asking the database.

It doesn't roll one back in a pool with `max: 1`, or one that isn't of `pg` and doesn't say how many connections it has. The bus' statements are then part of the open transaction, and it logs a warning once. So a test can begin a transaction before the bus does its work and roll it back afterwards, with `pool.query()` or a library such as `pg-transactional-tests`: give the pool `max: 1`, which that library does itself. In a pool with more connections, use a client from `pool.connect()` for a transaction, never `pool.query('begin')`: the bus can get the same connection in between, and rolls the transaction back.

#### Text encoding {#client-encoding}

`pg` always sends UTF-8. If your application changes that with `set client_encoding`, other than to `UTF8` or `SQL_ASCII`, Postgres stores any text that isn't ASCII as something else. Connections with the same setting read it back as it was, but any other, such as those of another service or `psql`, read it garbled and don't find a workflow by it. The bus logs an error for this as it starts. **From 3.0, it won't start.** The `client_encoding` option of `pg` does nothing, so it's harmless.

Don't only take the `set` out, since the bus then no longer finds what's stored. Instead:

1. Stop every service that uses the schema.
2. Repair what's stored, in each schema that the persistence or the [transport](/transports/postgres) uses. This is for a schema called `workflows` and `LATIN1`:

   ```sql
   DO $$
   DECLARE
     stored record;
   BEGIN
     FOR stored IN
       SELECT table_schema, table_name, column_name, data_type
       FROM information_schema.columns
       JOIN information_schema.tables USING (table_schema, table_name)
       WHERE table_schema = 'workflows'
         AND table_type = 'BASE TABLE'
         AND data_type IN ('text', 'jsonb')
     LOOP
       EXECUTE format(
         'UPDATE %1$I.%2$I
          SET %3$I = convert_from(convert_to(%3$I::text, %5$L), ''UTF8'')::%4$s
          WHERE %3$I::text ~ ''[^[:ascii:]]''',
         stored.table_schema, stored.table_name, stored.column_name, stored.data_type, 'LATIN1'
       );
     END LOOP;
   END $$;
   ```

3. Take the `set` out of every service, and start them.

The repair covers every table in the schema: workflow state and its keys, stored messages, the inbox, and the transport's messages, dead letters and queues. It fails, and changes nothing, if some text was stored right, such as by a service without the setting. Repair those tables one at a time then, leaving out the rows that are right. Try it on a copy of the database first.

The bus checks one connection as it starts, so don't change the setting later either.

## Lost connections

When an idle connection of the pool that the persistence makes is lost, it logs a warning, and the pool connects again when a connection is needed. If the connection of a [transaction](#transactions) is lost, the persistence logs a warning on any pool, and the message being handled fails and is retried.

A server can also be read-only after a failover, such as when a proxy or an old DNS entry still leads to the previous primary. A write then fails with Postgres' `25006`, and the persistence closes that connection, so the pool makes a new one, which can reach the new primary. The message is retried. Behind a pooler such as PgBouncer, the pooler decides which server that is.

### When the database stops answering

A server that freezes or drops off the network doesn't close its connections, and a query that waits for its answer could wait forever, even once a replacement has taken its address, as in a failover. So the persistence and the [transport](/transports/postgres) turn on TCP keepalive for the connections they make, with a delay of 10 seconds. A waiting query then fails within about 20 seconds of the server's host being gone or replaced, and the bus goes on with a new connection.

Your own `keepAlive` and `keepAliveInitialDelayMillis` in `connection` are used instead if you set them. A pool that you pass in keeps its own settings, and `pg` leaves keepalive off by default, so turn it on:

<<< @/snippets/postgres-shared-pool.ts

Keepalive doesn't end every query:

- **A server that's frozen while its host still answers**, such as a process that's stopped or a disk that hangs. The host answers keepalive, so the query waits until the server answers, or its host is gone or replaced.
- **A query sent just after the host was gone.** The operating system keeps sending it instead of checking the connection. Linux gives up after about 15 minutes (`net.ipv4.tcp_retries2`). If a replacement takes the address before then, the query fails the next time it's sent, up to 2 minutes later.

`query_timeout` in `connection`, or in your pool's settings, ends a query in both cases. It isn't set by default, because it also ends your own long queries that use the same connections, such as those of handlers with [`postgresTransaction(ctx)`](#transactions). Set it well above your slowest query.

## Tables

Each workflow state has a table in the schema, named after its `$name` with invalid characters removed and lowercased. It has the state's id, its version for optimistic concurrency, and the state itself as `jsonb`, with an `(id, version)` index and a partial index on each field that messages look it up by. That of a workflow that's [started by a key](#workflow-keys) has a `workflow_key` column too.

An `outgoing_messages` table in the schema holds messages sent with [delayed delivery](/guide/delayed-delivery) until they're due, and those of the [transactional outbox](/guide/outbox) until they're sent, with one partial index on when each reply is next available, and another for the rest, since [replies are claimed separately](/guide/delayed-delivery#replies-that-can-t-be-delivered). Buses claim them with `for update skip locked`, which needs Postgres 9.5 or later.

Its `failure` column has what the transport last refused a message with, for a bus that [parks messages](/guide/delayed-delivery#parked-messages). A parked message's `available_at` is `infinity`.

Postgres can't store a NUL character or half of a surrogate pair. A message with one, in its body or an attribute, can't be stored to send, and fails with `MessageNotSendable`. A workflow's state with one can't be saved, so the message being handled fails.

An `inbox` table in the schema records the messages each endpoint has handled with `withOutbox()`, keyed by endpoint and message id, so the [inbox](/guide/outbox#the-inbox) skips a copy of one, with an index on when each was recorded, which old records are removed by after 7 days. It's provisioned whether or not the bus uses `withOutbox()`, so turning the outbox on later needs no new resources.

A bus with [recurring messages](/guide/recurring-messages) also has a `bus_schedules` table, built like that of a workflow state, with a row for each schedule. Its transactions set `idle_in_transaction_session_timeout` to 10 seconds, for themselves only, which needs Postgres 9.6 or later.

A workflow state can't be stored under the name of one of these tables, of the [Postgres transport](/transports/postgres#tables)'s, or of their indexes. `provision()` and `initialize()` throw `WorkflowStateNameReserved` for one, whichever transport the bus uses.

## Transactions

With [`withOutbox()`](/guide/outbox), each message is handled in a transaction on a client checked out of the pool, which it holds until the transaction is committed or rolled back. Give the pool's `max` more connections than the bus' concurrency, and two more than that if it has [schedules](/guide/recurring-messages), and don't query the pool from handlers, which can deadlock once every connection is held. A copy of a message that's being handled, waiting on the [inbox](/guide/outbox#the-inbox) for the first copy's transaction to end, holds a connection and one of the bus' concurrency slots while it waits.

Transactions are begun with `begin isolation level read committed`, whatever the database's default. At repeatable read or serializable, a copy that waited on the inbox would fail with a serialization error rather than being skipped, and the message would be retried.

Handlers write their own data in the transaction with `postgresTransaction(ctx)`:

<<< @/snippets/outbox.ts#handler

To write with an ORM or query builder instead, see [Using an ORM with the outbox](/guide/outbox-orms).

`postgresTransaction(ctx)` returns the client's `query`, which throws once the transaction has ended. It refuses `begin`, `commit` and `rollback` with `TransactionStatementRefused`, and so an [ORM's own `transaction()`](/guide/outbox-orms#a-transaction-of-its-own). The message then fails, even if the handler catches the error. Don't use savepoints if the message has several handlers. A statement that fails rolls the transaction back, even if the error is caught, and the message then fails with `TransactionRolledBack`. To unit test such a handler, put `postgresTestTransaction(client)` on a fake context, as shown in [Transactional outbox](/guide/outbox#testing-handlers).

## Provisioning

The persistence creates nothing when the service starts. Create the schema, tables and indexes at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. Each is only created if it doesn't exist, and it's safe to run from several processes at once. The resource types are `postgres-schema`, `postgres-table`, `postgres-index`, and `postgres-column` for the ones that [parked messages](#parked-messages) and [workflow keys](#workflow-keys) need.

Deploy credentials need to create the schema, or the `CREATE` privilege on it if it exists, and to create tables and indexes in it. Creating an index on a large existing table blocks writes to it while it builds, so on a busy table create it yourself first with `CREATE INDEX CONCURRENTLY`, using the name and definition that `bus provision --dry-run --json` lists.

### Parked messages

An outgoing messages table provisioned before 2.1 has no `failure` column. `bus provision` adds it once the bus is configured with [`parkAfterRefusals`](/guide/delayed-delivery#parked-messages), so set it, provision with it, and then start the service with it. Otherwise `initialize()` throws `ResourcesNotProvisioned`. The plan lists it as a `postgres-column`. Buses on 2.0 can go on using the table.

- Only the table's owner can add a column, so run it with the role that provisioned the table. Any other fails with Postgres' `42501`.
- Adding it takes an instant, but has to wait for open transactions that use the table, such as those of handlers with the [outbox](/guide/outbox), and other messages wait behind it. So it gives up after 2 seconds and tries 5 times, then fails with `OutgoingMessagesTableLocked`. Run it again when no long handler is running.

### Workflow keys

The table of a workflow that's [started by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key) has a `workflow_key` column, with a unique index on the rows that have one. It holds a hash of the key, not the key itself. Tables of other workflows don't have either. When you give a workflow that's already in use a key, provision with the new version before you start it. Otherwise `initialize()` throws `ResourcesNotProvisioned`. The old version can go on using the table.

- Only the table's owner can add a column, as for [parked messages](#parked-messages).
- Adding the column takes an instant. Creating the index blocks writes to the table while Postgres reads it once, so for a very large table, add the column and then the index yourself first, with `CREATE UNIQUE INDEX CONCURRENTLY` and the name and predicate that `bus provision --dry-run --json` lists.
- Both have to wait for open transactions that use the table, and other messages of the workflow wait behind them. So each gives up after 2 seconds and tries 5 times, then fails with `WorkflowTableLocked`. Run it again when no long handler is running.
- `bus provision` and `initialize()` both refuse an index of that name that isn't unique, or has another predicate. Drop it and provision again.
- They also refuse one that isn't valid. `CREATE INDEX CONCURRENTLY` shows its index before it's done, and leaves it behind if it fails, such as because two rows have the same key. Wait until it's done, or drop it if it failed.
- If rows have the same key already, such as after the index was dropped, provisioning fails with `WorkflowKeysDuplicated`. Decide which instance keeps it, and set the `workflow_key` of the others to `null`.
- To let a completed instance's key be used again without deleting its row, set its `workflow_key` to `null`, and clear or change the key's field in `data`.

Messages that start the same key at once wait for each other, each with a connection of the pool, for up to a second. Then the message is [put back and tried again](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key). The limit is a `lock_timeout` on the statement that inserts the state. Your own queries in the transaction keep the `lock_timeout` they had.

Services that share a schema need [different state names](/guide/workflows/creating-a-workflow#what-it-doesn-t-do).

### Runtime permissions

Once provisioned, the service only reads and writes rows, including in the transactions of the [outbox](/guide/outbox). `bus provision --dry-run --permissions` prints the grants for a bus, with `<runtime_role>` standing for the role the service connects as:

```sql
GRANT USAGE ON SCHEMA "workflows" TO <runtime_role>;
GRANT SELECT, INSERT, UPDATE, DELETE ON "workflows"."outgoing_messages" TO <runtime_role>;
GRANT SELECT, INSERT, DELETE ON "workflows"."inbox" TO <runtime_role>;
GRANT SELECT, INSERT, UPDATE ON "workflows"."my-appstorefulfilment-workflow-state" TO <runtime_role>;
```

The outbox's transactions run the same statements, so they need nothing more. Tables your handlers write to with `postgresTransaction(ctx)` are yours, so grant those yourself.

At `initialize()` the persistence checks the schema, the outgoing messages and inbox tables and their indexes, and each workflow's table and indexes exist, by looking up their names in `pg_namespace` and with `to_regclass`, which needs no privileges beyond `USAGE` on the schema. It throws `ResourcesNotProvisioned` naming any that are missing. It also reads the connection's [`client_encoding`](#client-encoding), with the same query, or when it doesn't check the rest, with one of its own that it doesn't wait for.

## Running Postgres locally

```sh
docker run -d -e POSTGRES_PASSWORD=password -p 5432:5432 postgres
```

## See also

- [Provisioning](/guide/provisioning)
- [Workflows](/guide/workflows)
- [Transactional outbox](/guide/outbox)
- [`PostgresConfiguration`](/api/bus-postgres/interfaces/PostgresConfiguration), [`OutgoingMessagesTableLocked`](/api/bus-postgres/classes/OutgoingMessagesTableLocked), [`postgresTransaction`](/api/bus-postgres/functions/postgresTransaction) and [`postgresTestTransaction`](/api/bus-postgres/functions/postgresTestTransaction) in the API reference
