---
title: MySQL and MariaDB
titleTemplate: ':title persistence | @node-ts/bus'
description: Store sagas, delayed messages and the transactional outbox in MySQL or MariaDB with @node-ts/bus-mysql.
---

# MySQL and MariaDB

`@node-ts/bus-mysql` stores workflow state, and messages sent with [delayed delivery](/guide/delayed-delivery), in [MySQL](https://www.mysql.com/) or [MariaDB](https://mariadb.org/). This page covers installing, configuring and provisioning it.

<PackageBadge pkg="bus-mysql" />

It's tested on MySQL 8.4 and 26.10, and on MariaDB 10.11 and 13.1. It refuses to start on a version without `skip locked`, which is any before MySQL 8.0.1 or MariaDB 10.6, with `DatabaseVersionNotSupported`.

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-mysql @node-ts/bus-core
```

```sh [pnpm]
pnpm add @node-ts/bus-mysql @node-ts/bus-core
```

```sh [yarn]
yarn add @node-ts/bus-mysql @node-ts/bus-core
```

:::

Create a `MysqlPersistence` and pass it to the bus configuration:

<<< @/snippets/mysql.ts

`messageTypes` is [generated from your messages](/guide/serializers#generated-message-types). This workflow needs it because its messages and state have a `Date`, which JSON can't restore. One with only JSON fields doesn't.

## Configuration

| Option         | Description                                                                                                                                                                                            |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `connection`   | The [mysql2 pool](https://sidorares.github.io/node-mysql2/docs/examples/connections/create-pool) settings, such as `uri` and `connectionLimit`.                                                        |
| `databaseName` | The database of the bus' tables, such as `workflows`. Provisioning creates it if it doesn't exist. It can be the one your own tables are in, since the names of the bus' tables all start with `bus_`. |

The database in the `uri` is the one your handlers' statements use, so put your own there. The bus' statements always name `databaseName`.

To share a pool with the rest of your application, pass it as the second constructor argument. It has to be one of `mysql2/promise`, or `pool.promise()` of one of `mysql2`:

<<< @/snippets/mysql-shared-pool.ts

`bus.dispose()` closes the pool, so dispose the bus after everything else that uses it. The bus disposes itself on `SIGINT` and `SIGTERM`, unless [your application listens for them](/getting-started/shutting-down#shutting-down-yourself).

### Settings of the pool and server

The bus' own statements work the same whatever a pool or its sessions are set to, such as `typeCast`, `dateStrings`, `timezone`, `autocommit`, `sql_mode` or another isolation level. If your application returns a connection to a shared pool with a transaction open, the bus rolls that back before it uses the connection. For this, each read outside a transaction of [`withOutbox()`](/guide/outbox) has a short one of its own, which takes three more round trips to the database.

A few settings would lose data or make writes fail, so the bus doesn't start with them. It throws `DatabaseSettingNotSupported`, which names the setting:

- **`charset`** has to be `utf8mb4`, which is the default of `mysql2`. With another, text such as emoji would be changed as it's stored.
- **`sql_select_limit`** has to be unlimited, which is the default, or the bus wouldn't find every workflow that a message is for.
- **`binlog_format`** can't be `STATEMENT` on a server with a binary log, since the server then refuses writes in a read committed transaction.

The bus checks one connection as it starts. Don't change these on a shared pool's connections after that, such as with `set names`.

### Connecting to MySQL 8.4

MySQL logs users in with `caching_sha2_password` by default. Without TLS, `mysql2` then fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`, unless you set `allowPublicKeyRetrieval` in `connection`, or in the `uri` as `?allowPublicKeyRetrieval=true`. That trusts whoever answers, so only do it for development. In production, set `ssl`.

## Lost connections

When a connection is lost while it's used, the persistence logs a warning, and the pool connects again when one is needed. If a [transaction](#transactions) was using it, the message being handled fails and is retried. An idle connection that's closed is only logged at debug, since servers close those after their `wait_timeout`.

A server that drops off the network doesn't close its connections, so the persistence turns on TCP keepalive for those it makes, with a delay of 10 seconds. A waiting query then fails within about 20 seconds of the server's host being gone. Set `keepAliveInitialDelay` or `enableKeepAlive` in `connection` to change that. A pool that you pass in keeps its own settings.

Keepalive doesn't end a query on a server that's frozen while its host still answers.

A server that becomes read-only, such as in a failover, can keep its connections open. A write on one then fails, and the persistence closes that connection, so the pool connects to the new primary. The message is retried, and one that's delayed is sent later.

## Tables

All are InnoDB tables, whatever the server's default is.

- **`bus_workflow_<name>`** for each workflow state, named after its `$name`, in lowercase and with `_` for other characters. It has the state as JSON text, its version for optimistic concurrency, and `lookups`, with a hash of each field that has text, a number or a boolean. Each field that messages look the state up by has a virtual column, computed from `lookups`, with an index. MySQL allows 64 indexes on a table, so that's at most 63 fields. That of a workflow that's [started by a key](#workflow-keys) has a `workflow_key` column too, with an index of its own.
- **`bus_outgoing_messages`** holds messages sent with [delayed delivery](/guide/delayed-delivery) until they're due, and those of the [transactional outbox](/guide/outbox) until they're sent. Buses claim them with `for update skip locked`. A [parked](/guide/delayed-delivery#parked-messages) message has a `parked_at`.
- **`bus_inbox`** records the messages each endpoint has handled with `withOutbox()`, so the [inbox](/guide/outbox#the-inbox) skips a copy of one. Records are removed after 7 days. It's provisioned whether or not the bus uses `withOutbox()`, so turning the outbox on later needs no new resources.
- **`bus_workflow_bus_schedules`** has a row for each [recurring message](/guide/recurring-messages), on a bus that has any.

Lookups and ids are compared by hash, so upper and lower case, accents and spaces at the end all count, unlike in most of MySQL's collations. Times are in UTC.

A message or a workflow's state can't be larger than the server's `max_allowed_packet`, which is 64 MB by default on MySQL and 16 MB on MariaDB. Sending such a message fails with `MessageNotSendable`, and saving such a state with `WorkflowStateTooLarge`. A message can't be due after the year 9999.

## Transactions

With [`withOutbox()`](/guide/outbox), each message is handled in a transaction on a connection of the pool, which it holds until the transaction is committed or rolled back. Set `connectionLimit`, which is 10 by default, to more than the bus' concurrency, and two more than that if it has [schedules](/guide/recurring-messages). Don't query the pool from handlers, which can deadlock once every connection is held.

Handlers write their own data in the transaction with `mysqlTransaction(ctx)`:

<<< @/snippets/mysql-outbox.ts#handler

It has the `query` and `execute` of a `mysql2/promise` connection, which throw once the transaction has ended. Your tables have to be InnoDB too: MySQL can't roll back a MyISAM one.

- **Transactions are read committed**, whatever the server's default. A statement sees what others have committed by then, so a row can change between two reads. Read it with `for update` if what you write depends on it.
- **A deadlock fails the message, which is retried.** MySQL ends one of two transactions that wait for each other, so make handlers that write the same rows do so in the same order. If a handler catches the error, nothing more runs in the transaction, and the message fails with `TransactionRolledBack`.
- **Any other statement that fails only undoes itself**, so a handler can catch the error of an insert with a key that exists, and go on.
- **Don't begin, commit or roll back.** `mysqlTransaction(ctx)` refuses such a statement with `TransactionStatementRefused`. Savepoints work, but only use them if the message has one handler. Run each savepoint statement in a call of its own, without a `;` in a comment, and don't name one `bus_before_statement`, or the message can fail with `TransactionEndedEarly` though nothing was committed.
- **Don't run statements that commit.** MySQL commits the transaction before one such as `create table`, `truncate`, `lock tables` or `analyze table`, and a stored procedure can commit too. The bus notices as soon as the statement has run. Nothing more runs in the transaction, and the message fails with `TransactionEndedEarly` and is retried. What was written before the statement stays, so the retry writes it again. If the process stops or the database can't be reached before the bus has removed the message's [inbox](/guide/outbox#the-inbox) record, the retry is skipped as already handled, and the message is lost. The bus logs an error with its id if it can't remove the record.

A copy of a message that's being handled waits for the first copy's transaction to end, and holds a connection while it does. Waiting longer than `innodb_lock_wait_timeout`, which is 50 seconds by default, only makes it wait again.

### Testing handlers

Put `mysqlTestTransaction(client)` on a fake context to unit test a handler that uses `mysqlTransaction(ctx)`:

<<< @/snippets/mysql-outbox-testing.ts

### Using Drizzle

Pass the bus' client to `drizzle()`:

<<< @/snippets/orms/drizzle-mysql.ts

You don't need Drizzle's `transaction()` in a handler, since everything it writes is in the bus' transaction already. It throws `TransactionStatementRefused`. This library's tests run this example, on Drizzle 0.45. The other libraries in [Using an ORM with the outbox](/guide/outbox-orms) are only tested on Postgres.

## Provisioning

The persistence creates nothing when the service starts. Create the database, tables and indexes at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. Each is only created if it doesn't exist, and it's safe to run from several processes at once. That includes an index that's missing from a table that exists. The resource types are `mysql-database`, `mysql-table`, `mysql-index`, and `mysql-column` for the one that [workflow keys](#workflow-keys) need.

Deploy credentials need `CREATE`, `ALTER` and `INDEX` on the database.

When a new version of a workflow looks its state up by another field, `bus provision` adds a column and an index for it to the table, which finds what was saved before too. Other messages can be handled while the index is built, but each change first waits for open transactions that use the table, and messages of that workflow wait behind it. So it gives up after 2 seconds and tries 5 times, then fails with `TableLocked`. Run it again when no long handler is running.

### Workflow keys

The table of a workflow that's [started by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key) has a `workflow_key` column, with a unique index of the same name. It holds a hash of the key, not the key itself, and is `null` for an instance that was started without one. Tables of other workflows don't have either. When you give a workflow that's already in use a key, provision with the new version before you start it. Otherwise `initialize()` throws `ResourcesNotProvisioned`. The old version can go on using the table.

- Adding the column takes an instant, and other messages can be handled while the index is built. Both wait for open transactions as [above](#provisioning), and fail with `TableLocked` if those don't end.
- `bus provision` and `initialize()` both refuse an index of that name that isn't unique, or is on something else. Drop it and provision again.
- If rows have the same key already, such as after the index was dropped, provisioning fails with `WorkflowKeysDuplicated`. Decide which instance keeps it, and set the `workflow_key` of the others to `null`.
- Never drop the index while a service runs. Nothing keeps keys unique from then on, and MySQL gives no error. The same goes for a bus with `withResourceVerification(false)` and no index.
- To let a completed instance's key be used again without deleting its row, set its `workflow_key` to `null` and its `lookups` to `'{}'`, after which no message finds it.

Messages that start the same key at once wait for each other, each with a connection of the pool, for about a second. Then the message is [put back and tried again](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key). So is one that MySQL ends with a deadlock, such as when several wait and the first fails. For the statement that inserts the state, the bus sets the session's `innodb_lock_wait_timeout`, and puts it back after it. Your own queries in the transaction keep the one they had.

Services that share a database need [different state names](/guide/workflows/creating-a-workflow#what-it-doesnt-do).

### Runtime permissions

Once provisioned, the service only reads and writes rows. `bus provision --dry-run --permissions` prints the grants for a bus, with `<runtime_user>` standing for the user the service connects as:

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON `workflows`.`bus_outgoing_messages` TO <runtime_user>;
GRANT SELECT, INSERT, DELETE ON `workflows`.`bus_inbox` TO <runtime_user>;
GRANT SELECT, INSERT, UPDATE ON `workflows`.`bus_workflow_my_app_store_fulfilment_workflow_state` TO <runtime_user>;
```

Tables your handlers write to with `mysqlTransaction(ctx)` are yours, so grant those yourself.

At `initialize()` the persistence checks the [settings](#settings-of-the-pool-and-server) of a connection, and that the database, tables and indexes exist, in `information_schema`, which only shows a user what it has a privilege on. So a table without its grant is reported as missing too, with `ResourcesNotProvisioned`.

## Running MySQL locally

```sh
docker run -d -e MYSQL_ROOT_PASSWORD=password -e MYSQL_DATABASE=shop -p 3306:3306 mysql:8.4
```

## See also

- [Provisioning](/guide/provisioning)
- [Workflows](/guide/workflows)
- [Transactional outbox](/guide/outbox)
- [`MysqlConfiguration`](/api/bus-mysql/interfaces/MysqlConfiguration), [`mysqlTransaction`](/api/bus-mysql/functions/mysqlTransaction) and [`mysqlTestTransaction`](/api/bus-mysql/functions/mysqlTestTransaction) in the API reference
