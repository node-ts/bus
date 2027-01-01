---
title: MongoDB
titleTemplate: 'Sagas and the outbox pattern in :title | @node-ts/bus'
description: Store sagas, delayed messages and the transactional outbox in MongoDB with @node-ts/bus-mongodb.
---

# MongoDB

`@node-ts/bus-mongodb` stores workflow state, messages sent with [delayed delivery](/guide/delayed-delivery) and those of the [transactional outbox](/guide/outbox) in [MongoDB](https://www.mongodb.com/), using version 7 (7.9.1 or later) or 8 of the `mongodb` driver (MongoDB server 4.4 or later). The outbox needs a replica set or a sharded cluster. This page covers installing, configuring and provisioning it, and its transactions.

<PackageBadge pkg="bus-mongodb" />

## Installation

::: code-group

```sh [npm]
npm i @node-ts/bus-mongodb @node-ts/bus-core mongodb
```

```sh [pnpm]
pnpm add @node-ts/bus-mongodb @node-ts/bus-core mongodb
```

```sh [yarn]
yarn add @node-ts/bus-mongodb @node-ts/bus-core mongodb
```

:::

`mongodb` is only needed to pass your own `MongoClient`, or to use [transactions](#transactions). The persistence and your application need to share one copy of the driver: otherwise TypeScript refuses your `MongoClient` and `ClientSession`. The commands above install version 8. To share a client with a library that needs version 7, install the version it uses instead:

- TypeORM: `npm i mongodb@7`.
- Mongoose: the minor version that yours accepts, which is only one: `npm i mongodb@~7.10` for Mongoose 9.14.1, or `mongodb@~7.9.1` for 9.13 and 9.14.0. `mongodb@7` can install a later version, next to Mongoose's own copy. Earlier versions of Mongoose need an older driver than the persistence does, so upgrade it first.

`npm ls mongodb` lists the copies you have. You also get two:

- if your application has a version before 7.9.1, until you upgrade it,
- with pnpm, if you add `mongodb@7` after `@node-ts/bus-mongodb`, until you run `pnpm dedupe`, or
- with Yarn 1 and version 7, until you set the same version of `mongodb` in the `resolutions` of your `package.json`.

Create a `MongodbPersistence` and pass it to the bus configuration:

<<< @/snippets/mongodb.ts

`messageTypes` is [generated from your messages](/guide/serializers#generated-message-types). This workflow needs it because its messages and state have a `Date`, which JSON can't restore. One with only JSON fields doesn't.

## Configuration

| Option         | Description                                                                           |
| -------------- | ------------------------------------------------------------------------------------- |
| `connection`   | The connection string: a single server, a replica set, or a `mongodb+srv` connection. |
| `databaseName` | The database of the workflow collections.                                             |

To share a client with the rest of your application, pass your `MongoClient` as the second constructor argument. `bus.dispose()` closes the client, so dispose the bus after everything else that uses it. The bus disposes itself on `SIGINT` and `SIGTERM`, unless [your application listens for them](/getting-started/shutting-down#shutting-down-yourself).

## Collections

Each workflow state has a collection, named after its `$name` with invalid characters removed and lowercased, with an `{ id, version }` index and an index on each field that messages look it up by. That of a workflow that's [started by a key](#workflow-keys) has a unique index too.

An `outgoingmessages` collection, indexed on the kind of each message and when it's next available, since [replies are claimed separately](/guide/delayed-delivery#replies-that-can-t-be-delivered), holds messages sent with [delayed delivery](/guide/delayed-delivery) until they're due, and those of the [transactional outbox](/guide/outbox) until they're sent. For a bus that [parks messages](/guide/delayed-delivery#parked-messages), a message's `failure` has what the transport last refused it with. That needs no provisioning.

An `inbox` collection records the messages each endpoint has handled with `withOutbox()`, so the [inbox](/guide/outbox#the-inbox) skips a copy of one. It has a unique index on the endpoint and message id, and a [TTL index](https://www.mongodb.com/docs/manual/core/index-ttl/) on when each was recorded, so MongoDB removes records itself once they're 7 days old. It's provisioned whether or not the bus uses `withOutbox()`, so turning the outbox on later needs no new resources. While the unique index is still being built, MongoDB lets copies through, so a bus with `withOutbox()` or [`withSchedule()`](/guide/recurring-messages) doesn't start: `initialize()` throws `ResourcesNotProvisioned`. `bus provision` waits for the build, and services that already run go on.

A bus with [recurring messages](/guide/recurring-messages) also has a `bus_schedules` collection, like that of a workflow state, with a document for each schedule. It needs a replica set or a sharded cluster, as the outbox does.

A workflow state can't be stored in the `outgoingmessages` or `inbox` collection. `provision()` and `initialize()` throw `WorkflowStateNameReserved` for one named `inbox` or `outgoingmessages`, in any case.

Keys in the state are percent-encoded when stored (`$` as `%24`, `.` as `%2E` and `%` as `%25`), since MongoDB doesn't allow them in field names, and decoded when read.

::: warning Upgrading from 1.x
1.x encoded keys differently, so neither version finds the other's workflow state. **Stop every 1.x instance of a service with workflows before you upgrade it**, and convert its state with the script in [Upgrading to 2.0](/upgrading/v2#node-ts-bus-mongodb).
:::

## Transactions

With [`withOutbox()`](/guide/outbox), each message is handled in a transaction, in a `ClientSession` of the persistence's client. The transaction is started on the server, with a cheap read, before any handler runs. It reads one snapshot of the data and is committed with majority write concern, and a commit whose result is unknown, such as after a network error, is tried again for up to 2 minutes, as the driver's `withTransaction()` does.

::: warning A replica set is required
MongoDB only runs transactions on a replica set, or on a sharded cluster through mongos. A replica set of one member is enough, and MongoDB Atlas clusters are replica sets already. On a standalone server, a bus configured with `withOutbox()` or [`withSchedule()`](/guide/recurring-messages) throws `ReplicaSetRequired` from `initialize()`. Load-balanced mode (`loadBalanced=true`, such as behind a serverless or load-balanced proxy) isn't supported with `withOutbox()`: it pins a transaction to one connection, which can't run the operations that the handlers of a message send at the same time.
:::

<<< @/snippets/mongodb-outbox.ts#configure

Handlers write their own data in the transaction by passing the session from `mongoSession(ctx)` to each operation:

<<< @/snippets/mongodb-outbox.ts#handler

A session only runs operations on the client that started it, so pass your `MongoClient` to the `MongodbPersistence` constructor, as above, and run the handlers' operations on collections of that client. Every handler of the message shares the session, and the bus commits the transaction and ends the session, so:

- don't commit, abort or end the session, or start a transaction in it,
- only use it while the handler runs: the driver rejects an ended session, and `mongoSession(ctx)` throws `TransactionNotActive` once the transaction has ended, and
- an operation that fails, such as an insert with a duplicate key, aborts the whole transaction, even if the handler catches the error, so let the error fail the handler, or avoid it, such as with an upsert.

The handlers of a message run at the same time, so their operations on the session can overlap. The bus starts the transaction before they run, and MongoDB then runs the operations of a transaction one at a time, so that works on a replica set or a sharded cluster. The persistence's own operations, such as saving workflow state, run one at a time too. Within a handler, awaiting each operation keeps their order clear.

### Mongoose

Mongoose joins the transaction if it shares its client with the persistence. Connect it first, and pass `mongoose.connection.getClient()` to the `MongodbPersistence` constructor. In a handler, pass the session to each operation, as in `order.save({ session: mongoSession(ctx) })` or `Order.create([order], { session: mongoSession(ctx) })`.

- With two clients, the operation fails with `ClientSession must be from the same MongoClient`.
- An operation without the session isn't part of the transaction, so it's kept when the handler fails, and nothing reports it.
- Don't use `mongoose.connection.transaction()` in a handler: it runs a transaction of its own, in another session.
- `bus.dispose()` closes the client, so Mongoose's queries then fail with `Client must be connected before running operations`, although `mongoose.connection.readyState` is still 1.

This was tried by hand with Mongoose 9.14.1. Unlike the [ORMs for Postgres](/guide/outbox-orms), this library's own tests don't run it, so test a rollback of your own when you upgrade.

### When MongoDB aborts a transaction

MongoDB aborts a transaction, and nothing the message's handlers saved or sent is kept, when:

- an operation in it fails, even if the handler catches the error,
- it writes a document that another open transaction has written: MongoDB fails the write with a write conflict rather than waiting for the other transaction,
- it runs longer than `transactionLifetimeLimitSeconds`, 60 seconds by default, however long the bus [holds the message](/guide/long-running-processes#how-long-a-handler-can-take), so a handler that takes longer can never finish, or
- the replica set fails over to another primary.

The commit then throws `TransactionRolledBack` with the reason `aborted-by-database`, and the message is retried by the [recoverability policy](/guide/recoverability). An error from an operation itself, such as a write conflict, fails the handler and the message is retried the same way. A conflict over workflow state is a `WorkflowStateVersionConflict`, as it is without a transaction.

The [inbox](/guide/outbox#the-inbox) waits for the other transaction instead of failing: a copy of a message that's being handled starts its transaction again, every few milliseconds, until the first copy's transaction ends, holding one of the bus' concurrency slots while it waits.

To unit test such a handler, put `mongoTestSession(session)` on a fake context, and check the handler passed that session to a fake collection:

<<< @/snippets/mongodb-outbox-testing.ts

## When MongoDB doesn't answer at shutdown

`bus.dispose()` closes the client's connections once the bus' [time to close](/getting-started/shutting-down#what-dispose-waits-for) is up, even if MongoDB doesn't answer. The driver can't close a connection that it's still making, though. It gives up on that after 30 seconds, and the process keeps running until then. Nothing more is saved or sent in that time. If the process has to end sooner:

- **Set `connectTimeoutMS`** in the connection string, such as `mongodb://localhost:27017/?connectTimeoutMS=5000`. The driver then always gives up on a new connection after 5 seconds, so keep it above what your network needs.
- **Or call `process.exit()`** after `dispose()`, if your application [shuts down the bus itself](/getting-started/shutting-down#shutting-down-yourself).

## Provisioning

The persistence creates nothing when the service starts. Create the collections and indexes at deploy time with [`bus provision`](/guide/provisioning), or with `withAutoProvision()` for local development and tests. What exists is left as it is, and indexes are never dropped, so ones you add are safe. The resource types are `mongodb-collection` and `mongodb-index`. Deploy credentials need the `createCollection`, `createIndex` and `listCollections` actions on the database.

### Workflow keys

The collection of a workflow that's [started by a key](/guide/workflows/creating-a-workflow#one-instance-for-each-key) has a unique index on `key`, whose `partialFilterExpression` leaves out documents without one. The field holds a hash of the key, not the key itself. When you give a workflow that's already in use a key, provision with the new version before you start it. Otherwise `initialize()` throws `ResourcesNotProvisioned`, as it does for an index of that name with other options. The old version can go on using the collection.

It works on a standalone server too, but [the outbox](/guide/outbox), which keeps the state and the messages that the start sent together, needs a replica set.

- **While the index is being built, the service doesn't start.** MongoDB doesn't refuse a second instance for a key until the index is done, so `initialize()` throws `ResourcesNotProvisioned`. Wait for the build, or run `bus provision` again, which waits for it too.
- **If documents have the same key already**, such as after the index was dropped, provisioning fails with `WorkflowKeysDuplicated`. Decide which instance keeps it, and `$unset` the `key` of the others.
- **Never drop the index while a service runs.** Nothing keeps keys unique from then on, and MongoDB gives no error. The same goes for a bus with `withResourceVerification(false)` and no index.
- **A start doesn't wait long for a key that's held.** With the outbox, MongoDB refuses it at once, and the persistence looks for up to 250 milliseconds whether the other transaction is committed. Without it, the insert waits for up to a second. Then the message is [put back and tried again](/guide/workflows/creating-a-workflow#while-another-message-holds-the-key). That's only for the key: once the state is saved, the start waits for a majority of the replica set to have it, as any other write does.
- **Services that share a database** need [different state names](/guide/workflows/creating-a-workflow#what-it-doesn-t-do).

To let a completed instance's key be used again without deleting its document, `$unset` its `key`, and clear or change the key's field in `data`.

### Runtime permissions

Once provisioned, the service only reads and writes documents. `bus provision --dry-run --permissions` prints the privileges for a bus, ready for a role's `privileges` in `db.createRole()`:

```json
[
  {
    "resource": { "db": "workflows", "collection": "" },
    "actions": ["listCollections"]
  },
  {
    "resource": { "db": "workflows", "collection": "outgoingmessages" },
    "actions": ["find", "insert", "update", "remove", "listIndexes"]
  },
  {
    "resource": { "db": "workflows", "collection": "inbox" },
    "actions": ["find", "insert", "update", "remove", "listIndexes"]
  },
  {
    "resource": {
      "db": "workflows",
      "collection": "my-appstorefulfilment-workflow-state"
    },
    "actions": ["find", "insert", "update", "listIndexes"]
  }
]
```

The outbox's transactions run the same operations, so they need nothing more. Collections your handlers write to with `mongoSession(ctx)` are yours, so grant those yourself.

`listCollections` and `listIndexes` are for the check at `initialize()`, which throws `ResourcesNotProvisioned` naming any collection or index that's missing. MongoDB creates a collection when a document is first written to it, so without the check a missing collection is only noticed as a slow query, since it has no indexes.

## Running MongoDB locally

```sh
docker run -d -p 27017:27017 mongo
```

For the outbox, run it as a replica set of one member, and initiate it once with the host name the service connects to, so the connection string above, `mongodb://localhost:27017/?replicaSet=rs0`, finds it:

```sh
docker run -d --name mongo -p 27017:27017 mongo --replSet rs0
docker exec mongo mongosh --quiet --eval "rs.initiate({ _id: 'rs0', members: [{ _id: 0, host: 'localhost:27017' }] })"
```

## See also

- [Provisioning](/guide/provisioning)
- [Workflows](/guide/workflows)
- [Transactional outbox](/guide/outbox)
- [`MongodbConfiguration`](/api/bus-mongodb/interfaces/MongodbConfiguration), [`mongoSession`](/api/bus-mongodb/functions/mongoSession), [`mongoTestSession`](/api/bus-mongodb/functions/mongoTestSession) and [`ReplicaSetRequired`](/api/bus-mongodb/classes/ReplicaSetRequired) in the API reference
