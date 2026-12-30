import { Bus } from '@node-ts/bus-core'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'

// #region transport
const bus = Bus.configure()
  .withTransport(
    new RabbitMqTransport({
      queueName: 'reservations',
      connectionString: 'amqp://guest:guest@localhost'
    })
  )
  // Creates the queue on start, for development only
  .withAutoProvision()
  .withHandler(reserveRoomHandler)
  .build()
// #endregion transport

await bus.initialize()
await bus.start()
