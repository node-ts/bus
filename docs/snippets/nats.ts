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
