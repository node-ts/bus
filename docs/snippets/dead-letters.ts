import { Bus } from '@node-ts/bus-core'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'

const bus = Bus.configure()
  .withTransport(
    new RabbitMqTransport({
      queueName: 'reservations-service',
      connectionString: 'amqp://guest:guest@localhost',
      managementUrl: 'http://localhost:15672'
    })
  )
  .build()

// #region api
// The service's own dead letters, 100 at most. The bus doesn't need to be initialized or started.
const { deadLetters, more, incomplete, others } = await bus.listDeadLetters({
  messageName: 'reservations/reserve-room',
  failedAfter: new Date('2026-12-30T03:00:00Z')
})

// Puts them back in the service's queue, and returns the ids of those it replayed
const replayed = await bus.replayDeadLetters({
  ids: deadLetters.map(({ id }) => id)
})
// #endregion api

console.log(replayed, more, incomplete, others)

await bus.dispose()
