# @node-ts/bus-mysql

The [MySQL](https://www.mysql.com/) and [MariaDB](https://mariadb.org/) persistence for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. It stores sagas, delayed messages and the transactional outbox, in MySQL 8.4 or MariaDB 10.11, or a later version of either.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-mysql)](https://www.npmjs.com/package/@node-ts/bus-mysql)

**[Documentation](https://node-ts.github.io/bus/persistence/mysql)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-mysql/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-mysql @node-ts/bus-core @node-ts/bus-messages
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send.

## Usage

Create a `MysqlPersistence` and pass it to the bus configuration:

<!-- <<< @/snippets/mysql.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import { MysqlConfiguration, MysqlPersistence } from '@node-ts/bus-mysql'
import { messageTypes } from './message-types.generated.js'
import { fulfilmentWorkflow } from './workflows/fulfilment-workflow.js'

const mysqlConfiguration: MysqlConfiguration = {
  // Passed to createPool() of mysql2
  connection: {
    uri: 'mysql://root:password@localhost:3306/shop',
    // Lets mysql2 log in to MySQL 8.4 without TLS. Leave it out in production, and set `ssl` instead.
    allowPublicKeyRetrieval: true,
    connectionLimit: 10
  },
  databaseName: 'workflows'
}
const mysqlPersistence = new MysqlPersistence(mysqlConfiguration)

const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(mysqlPersistence)
  .withWorkflow(fulfilmentWorkflow)
  // For local development: creates a table, and indexes for its lookups, for each workflow state when the bus
  // initializes. In production, create them at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
```

`messageTypes` is [generated from your messages](https://node-ts.github.io/bus/guide/serializers#generated-message-types). This workflow needs it because its messages and state have a `Date`, which JSON can't restore. One with only JSON fields doesn't.

The example uses top-level `await`, so it runs as an ES module. In CommonJS, wrap it in an `async` function.

## Configuration

| Option         | Default | Description                                                                                                               |
| -------------- | ------- | ------------------------------------------------------------------------------------------------------------------------- |
| `connection`   |         | The settings of the `mysql2` pool, such as `uri` and `connectionLimit`. The database in the `uri` is for your own tables. |
| `databaseName` |         | The database of the bus' tables, whose names all start with `bus_`.                                                       |

To share a pool with the rest of your application, pass a `Pool` of `mysql2/promise` as the second constructor argument.

## Learn more

- [MySQL and MariaDB](https://node-ts.github.io/bus/persistence/mysql): the tables `bus provision` creates, the grants it needs at runtime, and how transactions work
- [Workflows](https://node-ts.github.io/bus/guide/workflows)
- [Transactional outbox](https://node-ts.github.io/bus/guide/outbox): `withOutbox()` handles each message in a transaction, and handlers write their own data in it with `mysqlTransaction(ctx)`
- [Delayed delivery](https://node-ts.github.io/bus/guide/delayed-delivery) and [recurring messages](https://node-ts.github.io/bus/guide/recurring-messages)
