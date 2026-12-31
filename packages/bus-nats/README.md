# @node-ts/bus-nats

The [NATS JetStream](https://docs.nats.io/nats-concepts/jetstream) transport for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. Messages are stored in streams until each service has handled them, with delayed retries and dead letters. It needs NATS 2.12.4 or later, with JetStream turned on.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-nats)](https://www.npmjs.com/package/@node-ts/bus-nats)

**[Documentation](https://node-ts.github.io/bus/transports/nats)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-nats/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-nats @node-ts/bus-core @node-ts/bus-messages
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send.

## Usage

Configure a `NatsTransport` and pass it to the bus configuration:

<!-- <<< @/snippets/nats.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import { NatsTransport, NatsTransportConfiguration } from '@node-ts/bus-nats'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'

const natsConfiguration: NatsTransportConfiguration = {
  queueName: 'reservations-service',
  connection: { servers: 'nats://localhost:4222' }
}
const natsTransport = new NatsTransport(natsConfiguration)

const bus = Bus.configure()
  .withTransport(natsTransport)
  .withHandler(reserveRoomHandler)
  // For local development: creates the streams and the service's consumers when the bus initializes. In
  // production, create them at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
```

The example uses top-level `await`, so it runs as an ES module. In CommonJS, wrap it in an `async` function.

> **Provision a service that handles a message before another one sends it.** NATS drops a message that no service has been provisioned to receive, and doesn't say so.

> **A power cut can lose messages that NATS has confirmed**, since by default it only writes them to the disk every 2 minutes. [Run three servers, or set `sync_interval: always`](https://node-ts.github.io/bus/transports/nats#keeping-messages-safe).

## Configuration

| Option       | Default                | Description                                                                                                                            |
| ------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`  |                        | The queue this service receives from.                                                                                                  |
| `connection` | `{}` (localhost)       | The `connect()` options of `@nats-io/transport-node`, such as `servers`, `user`, `pass`, `authenticator` and `tls`.                    |
| `prefix`     | `bus`                  | What every stream and subject starts with. Services that send each other messages need the same one.                                   |
| `ackWaitMs`  | `30000`                | How long a received message is held for, in milliseconds, before it's delivered again. The bus renews it while the message is handled. |
| `replicas`   | `3`, or `1` on its own | How many servers of a cluster keep each stream that provisioning creates.                                                              |

Retried messages wait in NATS until they're due. How many attempts a message gets, and how long it waits between them, is up to the bus' recoverability policy. Dead-lettered messages go to a stream of their own, with why they failed in a `bus-failure` header, until you replay or remove them.

## Learn more

- [NATS](https://node-ts.github.io/bus/transports/nats): the streams, what `bus provision` creates, the permissions it needs at runtime, keeping messages safe, and pruning
- [Provisioning](https://node-ts.github.io/bus/guide/provisioning)
- [Retries and dead letters](https://node-ts.github.io/bus/guide/recoverability)
