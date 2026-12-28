import { Bus, BusConfiguration } from '@node-ts/bus-core'
import {
  PostgresConfiguration,
  PostgresPersistence
} from '@node-ts/bus-postgres'
import {
  RabbitMqTransport,
  RabbitMqTransportConfiguration
} from '@node-ts/bus-rabbitmq'
import { reserveRoomHandler } from './handlers/reserve-room-handler.js'
import { RoomReserved } from './messages/reserve-room.js'

const rabbitConfiguration: RabbitMqTransportConfiguration = {
  queueName: 'reservations-service',
  deadLetterQueueName: 'reservations-service-dead-letter',
  connectionString: 'amqp://guest:guest@localhost:5672'
}

const postgresConfiguration: PostgresConfiguration = {
  // Passed to a pg Pool
  connection: {
    connectionString: 'postgres://postgres:password@localhost:5432/postgres',
    max: 10
  },
  schemaName: 'workflows'
}

// #region local
// src/index.ts: creates what's missing when the bus initializes, for local development
const bus = Bus.configure()
  .withTransport(new RabbitMqTransport(rabbitConfiguration))
  .withPersistence(new PostgresPersistence(postgresConfiguration))
  .withHandler(reserveRoomHandler)
  // The handler publishes it, so it needs an exchange
  .withSentMessages(RoomReserved)
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
// #endregion local

// #region configuration
// src/bus-configuration.ts: the bus the service runs, and what `bus provision` creates
export const busConfiguration = (): BusConfiguration =>
  Bus.configure()
    .withTransport(new RabbitMqTransport(rabbitConfiguration))
    .withPersistence(new PostgresPersistence(postgresConfiguration))
    .withHandler(reserveRoomHandler)
    .withSentMessages(RoomReserved)
// #endregion configuration

const start = async () => {
  // #region provisioned
  // src/main.ts: creates nothing, and fails fast if anything the bus needs is missing
  const bus = busConfiguration().build()
  await bus.initialize()
  await bus.start()
  // #endregion provisioned
}

export { start }
