# @node-ts/bus

**Reliable events and sagas between TypeScript services, on the broker and database you already run.**

[![npm](https://img.shields.io/npm/v/@node-ts/bus-core)](https://www.npmjs.com/package/@node-ts/bus-core) [![CI](https://circleci.com/gh/node-ts/bus/tree/master.svg?style=shield)](https://circleci.com/gh/node-ts/bus/tree/master) [![npm downloads](https://img.shields.io/npm/dm/@node-ts/bus-core)](https://www.npmjs.com/package/@node-ts/bus-core)

It's a service bus, or message bus, for Node.js applications where one thing happening, such as an order being placed, sets off work in other services. A service publishes an event, and the others handle it with a function. The library delivers it through your message broker, such as RabbitMQ or Amazon SQS, retries it if a handler fails, and keeps track of processes that take several steps, called _sagas_ or _workflows_, in your database.

This saga ships an order once it's paid for, or cancels it if it isn't paid for in time:

<!-- <<< @/snippets/order-saga.ts -->

```ts
import { Bus, defineWorkflow, WorkflowState } from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'

const OrderPlaced = defineEvent('shop/order-placed')<{ id: string }>()
const OrderPaid = defineEvent('shop/order-paid')<{ id: string }>()
const PaymentOverdue = defineCommand('shop/payment-overdue')<{ id: string }>()

class OrderState extends WorkflowState {
  static readonly NAME = 'shop/order-state'
  readonly $name = OrderState.NAME
  id!: string
}

const orderSaga = defineWorkflow(OrderState)
  .startedBy(OrderPlaced, async ({ id }, _order, ctx) => {
    // The timeout: 5 seconds here, but it could be 30 days
    await ctx.send(PaymentOverdue({ id }), { deliverAfter: 5_000 })
    return { id } // Saved for the next step. If this throws, nothing is sent
  })
  // `lookup` reads the order's id from the event; `mapsTo` is the field it matches
  .when(OrderPaid, { lookup: e => e.id, mapsTo: 'id' }, (_e, order, ctx) => {
    console.log(`Shipping ${order.id}`)
    return ctx.complete()
  })
  // Needs no lookup: it comes back to the order that sent it
  .when(PaymentOverdue, (_command, order, ctx) => {
    console.log(`Cancelling ${order.id}, which wasn't paid for in time`)
    return ctx.complete()
  })

const bus = Bus.configure().withWorkflow(orderSaga).build()
await bus.initialize()
await bus.start()
await bus.publish(OrderPlaced({ id: 'order-1' }))
await bus.publish(OrderPlaced({ id: 'order-2' }))
await bus.publish(OrderPaid({ id: 'order-1' }))
```

To run it, install the bus, save the code as `order.mts` and start it with Node.js 24 or later:

```sh
npm i @node-ts/bus-core @node-ts/bus-messages
node order.mts
```

It ships `order-1`, and cancels `order-2` after 5 seconds. It first warns that the timeouts are only in memory, and it keeps running, as a service does, until you press Ctrl+C. This runs in memory, with nothing else to set up. [With a broker and a database](#brokers-and-databases), the same saga can span services: orders and their timeouts survive a restart, and any instance of the service can handle an order's next step.

## Start a service

```sh
npm create @node-ts/bus-app
```

This creates a service on RabbitMQ, Amazon SQS, Google Cloud Pub/Sub, Redis, NATS or Postgres, with Postgres, MySQL or MongoDB as its database. It has a handler, a saga and their tests, and is ready to run in Docker. To add the bus to an application you have, start with [Installation](https://node-ts.github.io/bus/getting-started/installation).

**[Documentation](https://node-ts.github.io/bus)** · [Tutorial](https://node-ts.github.io/bus/tutorial) · [Examples](./examples) · [Handling messages](https://node-ts.github.io/bus/getting-started/handling-messages) · [API reference](https://node-ts.github.io/bus/api/) · [Upgrading to 2.0](https://node-ts.github.io/bus/upgrading/v2)

## Features

- **[Sagas](https://node-ts.github.io/bus/guide/workflows)** coordinate a process over seconds or weeks, with their state saved after each step and [timeouts](https://node-ts.github.io/bus/guide/workflows/timeouts) for the steps that never happen.
- **[Transactional outbox](https://node-ts.github.io/bus/guide/outbox)**: brokers can deliver a message twice, and a crash can lose the ones a handler was about to send. Turn on `withOutbox()`, and your data, the saga's state and the messages a handler sends are saved in one transaction, in Postgres, MySQL or a MongoDB replica set, and a message that was already handled is skipped.
- **[Retries and dead letters](https://node-ts.github.io/bus/guide/recoverability)**: a failed message is tried again with growing delays, up to 10 attempts by default, then moved to a dead letter queue with the reason it failed.
- **[Delayed messages](https://node-ts.github.io/bus/guide/delayed-delivery)** are kept in your database until they're due, minutes or months later, so they work on any broker.
- **[Plain functions](https://node-ts.github.io/bus/getting-started/handling-messages)**: handlers need no classes, decorators or container, and are [tested](https://node-ts.github.io/bus/guide/testing) by calling them. Classes work too.
- **[Type checked](https://node-ts.github.io/bus/guide/serializers)**: messages, saga state and the mapping between them are checked by the compiler, including fields that JSON would lose, such as a `Date`.
- **[Provisioning](https://node-ts.github.io/bus/guide/provisioning)**: one command creates the queues, topics and tables when you deploy, so services don't need permission to.

The bus runs inside your services, so beyond your broker and database there's no server to operate.

## Brokers and databases

A _transport_ carries the messages, and a _persistence_ stores sagas, delayed messages and the outbox. Changing the transport doesn't change your handlers.

| Runs on                                                                         | As                                                                                                                                   | Package                                                            |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| [RabbitMQ](https://node-ts.github.io/bus/transports/rabbitmq)                   | Transport                                                                                                                            | [@node-ts/bus-rabbitmq](./packages/bus-rabbitmq)                   |
| [Amazon SQS and SNS](https://node-ts.github.io/bus/transports/amazon-sqs)       | Transport                                                                                                                            | [@node-ts/bus-sqs](./packages/bus-sqs)                             |
| [AWS Lambda](https://node-ts.github.io/bus/transports/sqs-lambda)               | Receiver, for SQS                                                                                                                    | [@node-ts/bus-sqs-lambda](./packages/bus-sqs-lambda)               |
| [Azure Service Bus](https://node-ts.github.io/bus/transports/azure-service-bus) | Transport                                                                                                                            | [@node-ts/bus-azure-service-bus](./packages/bus-azure-service-bus) |
| [Google Cloud Pub/Sub](https://node-ts.github.io/bus/transports/google-pubsub)  | Transport                                                                                                                            | [@node-ts/bus-google-pubsub](./packages/bus-google-pubsub)         |
| [Redis or Valkey](https://node-ts.github.io/bus/transports/redis)               | Transport                                                                                                                            | [@node-ts/bus-redis](./packages/bus-redis)                         |
| [NATS](https://node-ts.github.io/bus/transports/nats)                           | Transport                                                                                                                            | [@node-ts/bus-nats](./packages/bus-nats)                           |
| PostgreSQL                                                                      | [Transport](https://node-ts.github.io/bus/transports/postgres) and [persistence](https://node-ts.github.io/bus/persistence/postgres) | [@node-ts/bus-postgres](./packages/bus-postgres)                   |
| [MySQL and MariaDB](https://node-ts.github.io/bus/persistence/mysql)            | Persistence                                                                                                                          | [@node-ts/bus-mysql](./packages/bus-mysql)                         |
| [MongoDB](https://node-ts.github.io/bus/persistence/mongodb)                    | Persistence                                                                                                                          | [@node-ts/bus-mongodb](./packages/bus-mongodb)                     |

For another broker or database, [write an adapter](https://node-ts.github.io/bus/transports/custom) and check it with the test suites in [@node-ts/bus-test](./packages/bus-test).

## Other packages

- [@node-ts/bus-core](./packages/bus-core): the bus itself, with an in-memory transport and persistence for development and tests
- [@node-ts/bus-messages](./packages/bus-messages): declares commands and events, for the packages your services share
- [@node-ts/bus-nestjs](./packages/bus-nestjs): a [NestJS](https://node-ts.github.io/bus/guide/nestjs) module, with handlers and workflows as providers
- [@node-ts/bus-opentelemetry](./packages/bus-opentelemetry): [OpenTelemetry](https://node-ts.github.io/bus/guide/opentelemetry) tracing and metrics
- [@node-ts/bus-cli](./packages/bus-cli): creates queues and tables at deploy time, and generates message types
- [@node-ts/ddd](./packages/ddd): [domain-driven design](https://node-ts.github.io/bus/ddd), with aggregates that are saved safely on your own ORM or SQL. It works on its own, and publishes their events with the bus
- [@node-ts/create-bus-app](./packages/create-bus-app): `npm create @node-ts/bus-app`

## Contributing

See [CONTRIBUTING.md](./CONTRIBUTING.md) for the setup, tests and [design principles](./CONTRIBUTING.md#design-principles). Upgrading from 1.x is covered in [MIGRATING.md](./MIGRATING.md).

## License

[MIT](./LICENSE). @node-ts/bus is an independent open source project. It isn't affiliated with, endorsed by or sponsored by the owners of the products named here or in its packages' keywords, whose names are trademarks of their respective owners.
