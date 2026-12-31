# @node-ts/bus-google-pubsub

The [Google Cloud Pub/Sub](https://cloud.google.com/pubsub/docs/overview) transport for [@node-ts/bus](https://node-ts.github.io/bus): reliable events and sagas between TypeScript services, on the broker and database you already run. It sends each message to a topic of its own, gives each service a subscription to the ones it handles, and retries failed messages after a delay.

[![npm](https://img.shields.io/npm/v/@node-ts/bus-google-pubsub)](https://www.npmjs.com/package/@node-ts/bus-google-pubsub)

**[Documentation](https://node-ts.github.io/bus/transports/google-pubsub)** · [Changelog](https://github.com/node-ts/bus/blob/master/packages/bus-google-pubsub/CHANGELOG.md)

## Installation

Requires Node.js 24 or later.

```sh
npm i @node-ts/bus-google-pubsub @node-ts/bus-core @node-ts/bus-messages
```

It needs [@node-ts/bus-core](https://www.npmjs.com/package/@node-ts/bus-core), which is the bus itself. [@node-ts/bus-messages](https://www.npmjs.com/package/@node-ts/bus-messages) declares the messages your services send.

## Usage

Configure a `GooglePubSubTransport` and pass it to the bus configuration:

<!-- <<< @/snippets/google-pubsub.ts -->

```ts
import { Bus } from '@node-ts/bus-core'
import {
  GooglePubSubTransport,
  GooglePubSubTransportConfiguration
} from '@node-ts/bus-google-pubsub'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

const pubSubConfiguration: GooglePubSubTransportConfiguration = {
  queueName: 'reservations-service',
  deadLetterQueueName: 'reservations-service',
  // Without it, the project is that of the credentials
  projectId: process.env.GOOGLE_CLOUD_PROJECT
}
const pubSubTransport = new GooglePubSubTransport(pubSubConfiguration)

const bus = Bus.configure()
  .withTransport(pubSubTransport)
  .withHandler(reserveRoomHandler)
  // The handler publishes it, so it needs a topic
  .withSentMessages(RoomReserved)
  // For local development: creates the topics and subscriptions when the bus initializes. In production, create them
  // at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
```

## Configuration

| Option                    | Default       | Description                                                                                                                               |
| ------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `queueName`               |               | The name of the service. Its queue, and its subscription to each message, are named after it.                                             |
| `deadLetterQueueName`     | `dead-letter` | Where messages go once they're out of attempts, or when a handler fails them. Every service shares the default, so give each its own.     |
| `projectId`               |               | The project of the topics and subscriptions. The default is `PUBSUB_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT`, or that of the credentials.      |
| `ackDeadlineSeconds`      | `30`          | How long Pub/Sub holds a message before it delivers it again, from 10 to 600. The bus renews it while a handler runs.                     |
| `messageRetentionSeconds` | `604800`      | How long Pub/Sub keeps a message that isn't handled, up to 31 days.                                                                       |
| `resolveTopicName`        |               | Maps a message name to its topic. By default a leading `@` is dropped, and characters other than letters, digits, `_` and `-` become `-`. |

It uses Google's application default credentials. Pass your own `PubSub` client to the constructor for others. To use the emulator, set `PUBSUB_EMULATOR_HOST`.

## Learn more

- [Google Cloud Pub/Sub](https://node-ts.github.io/bus/transports/google-pubsub): the topics and subscriptions `bus provision` creates, the roles it needs at runtime, its limits, and running the emulator
- [Provisioning](https://node-ts.github.io/bus/guide/provisioning)
- [Retries and dead letters](https://node-ts.github.io/bus/guide/recoverability)
