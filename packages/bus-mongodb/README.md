# @node-ts/bus-mongodb

The [MongoDB](https://www.mongodb.com/) persistence for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. It stores sagas and delayed messages, and the transactional outbox on a replica set. It uses version 7 (7.9.1 or later) or 8 of the `mongodb` driver (MongoDB server 4.4 or later).

[![npm](https://img.shields.io/npm/v/@node-ts/bus-mongodb)](https://www.npmjs.com/package/@node-ts/bus-mongodb)

**[Documentation](https://node-ts.github.io/bus/persistence/mongodb)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-mongodb/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-mongodb @node-ts/bus-core @node-ts/bus-messages mongodb
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send.

`mongodb` is only needed to pass your own `MongoClient`, or to use transactions. This installs version 8. To share a client with TypeORM, install `mongodb@7` instead, and with Mongoose 9.13, `mongodb@~7.9.1`: with another copy of the driver than the persistence's, TypeScript refuses your `MongoClient`. A version before 7.9.1, pnpm and Yarn 1 can also [leave you with two copies](https://node-ts.github.io/bus/persistence/mongodb#installation).

## Usage

Create a `MongodbPersistence` and pass it to the bus configuration:

<!-- <<< @/snippets/mongodb.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import { MongodbConfiguration, MongodbPersistence } from '@node-ts/bus-mongodb'
import { messageTypes } from './message-types.generated.js'
import { fulfilmentWorkflow } from './workflows/fulfilment-workflow.js'

const configuration: MongodbConfiguration = {
  connection: 'mongodb://localhost:27017',
  databaseName: 'workflows'
}
const mongodbPersistence = new MongodbPersistence(configuration)

const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(mongodbPersistence)
  .withWorkflow(fulfilmentWorkflow)
  // For local development: creates a collection, and indexes for its lookups, for each workflow state when the bus
  // initializes. In production, create them at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
```

`messageTypes` is [generated from your messages](https://node-ts.github.io/bus/guide/serializers#generated-message-types). This workflow needs it because its messages and state have a `Date`, which JSON can't restore. One with only JSON fields doesn't.

The example uses top-level `await`, so it runs as an ES module. In CommonJS, wrap it in an `async` function.

> **Upgrading from 1.x?** Workflow state keys are encoded differently in 2.0, and state saved by 1.x isn't migrated or found. Read [Upgrading to 2.0](https://node-ts.github.io/bus/upgrading/v2#node-ts-bus-mongodb) before you upgrade.

## Configuration

| Option         | Default | Description                                                                           |
| -------------- | ------- | ------------------------------------------------------------------------------------- |
| `connection`   |         | The connection string: a single server, a replica set, or a `mongodb+srv` connection. |
| `databaseName` |         | The database of the workflow collections.                                             |

To share a client with the rest of your application, pass your `MongoClient` as the second constructor argument.

## Learn more

- [MongoDB](https://node-ts.github.io/bus/persistence/mongodb): the collections and indexes `bus provision` creates, the privileges it needs at runtime, and how keys are stored
- [Workflows](https://node-ts.github.io/bus/guide/workflows)
- [Delayed delivery](https://node-ts.github.io/bus/guide/delayed-delivery): messages sent with `deliverAfter` or `deliverAt` are kept in an `outgoingmessages` collection until they're due
- [Transactional outbox](https://node-ts.github.io/bus/guide/outbox): `withOutbox()` handles each message in a MongoDB transaction, which needs a replica set, and handlers write their own data in it with `mongoSession(ctx)`
- [Recurring messages](https://node-ts.github.io/bus/guide/recurring-messages): `withSchedule()` sends a message at the times of a cron expression or at an interval, and a `bus_schedules` collection keeps track of what was sent, in a transaction, which needs a replica set
