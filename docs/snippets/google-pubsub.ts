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
