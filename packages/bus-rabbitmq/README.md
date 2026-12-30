# @node-ts/bus-rabbitmq

The [RabbitMQ](https://www.rabbitmq.com/) transport for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. It declares the exchanges and queues your handlers need, and retries failed messages after a delay, with no broker plugins. It runs on RabbitMQ 3.13 and 4.x.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-rabbitmq)](https://www.npmjs.com/package/@node-ts/bus-rabbitmq)

**[Documentation](https://node-ts.github.io/bus/transports/rabbitmq)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-rabbitmq/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-rabbitmq @node-ts/bus-core @node-ts/bus-messages
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send.

## Usage

Configure a `RabbitMqTransport` and pass it to the bus configuration:

<!-- <<< @/snippets/rabbitmq.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import {
  RabbitMqTransport,
  RabbitMqTransportConfiguration
} from '@node-ts/bus-rabbitmq'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

const rabbitConfiguration: RabbitMqTransportConfiguration = {
  queueName: 'reservations-service',
  deadLetterQueueName: 'reservations-service-dead-letter',
  connectionString: 'amqp://guest:guest@localhost'
}
const rabbitMqTransport = new RabbitMqTransport(rabbitConfiguration)

const bus = Bus.configure()
  .withTransport(rabbitMqTransport)
  .withHandler(reserveRoomHandler)
  // The handler publishes it, so it needs an exchange
  .withSentMessages(RoomReserved)
  // For local development: declares the exchanges and queues, and binds them, when the bus initializes. In
  // production, declare them at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
```

The example uses top-level `await`, so it runs as an ES module. In CommonJS, wrap it in an `async` function.

## Configuration

| Option                | Default       | Description                                                                                                                                                                                         |
| --------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`           |               | The service queue to create and read messages from.                                                                                                                                                 |
| `connectionString`    |               | An AMQP connection string, such as `amqp://guest:guest@localhost`.                                                                                                                                  |
| `deadLetterQueueName` | `dead-letter` | Where messages go once they're out of attempts, or when a handler fails them. Every service shares the default, so give each its own.                                                               |
| `queueType`           | `quorum`      | The type of the queues it declares: `quorum` or `classic`. RabbitMQ can't change it later, so set it to `classic` to upgrade a service from 1.x.                                                    |
| `persistentMessages`  | `true`        | Whether messages are sent as persistent, so they survive a broker restart.                                                                                                                          |
| `managementUrl`       |               | The URL of the management API, such as `http://rabbitmq:15672`, which only `bus prune` uses to list the queue's bindings. It must be the same broker as `connectionString`.                         |
| `connectionRecovery`  | enabled       | How to reconnect when the connection or channel is lost: `{ enabled: true, initialDelay: 100, maxDelay: 30000, factor: 2, jitter: 0.2, maxRetries: Infinity }`. The first connection isn't retried. |

Retried messages wait in durable `<queue>-retry-<n>ms` queues until their delay expires, and then go back to the service queue. How many attempts a message gets, and how long it waits between them, is up to the bus' recoverability policy. Dead-lettered messages carry why they failed in a `bus-failure` header.

## Learn more

- [RabbitMQ](https://node-ts.github.io/bus/transports/rabbitmq): queue types, the topology `bus provision` declares, the permissions it needs at runtime, publisher confirms, persistent messages and connection recovery
- [Retries and dead letters](https://node-ts.github.io/bus/guide/recoverability)
- [Upgrading to 2.0](https://node-ts.github.io/bus/upgrading/v2#node-ts-bus-rabbitmq)
