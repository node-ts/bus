import { Bus, handlerFor, sleep } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { PostgresPersistence } from '@node-ts/bus-postgres'
import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { silentLogger } from '@node-ts/bus-test'

const { QUEUE_NAME, RABBITMQ_URL, POSTGRES_URL, SIGNAL } = process.env
const signal = SIGNAL as NodeJS.Signals

const InterruptedCommand = defineCommand(
  '@node-ts/bus-rabbitmq/interrupted-command'
)()

const bus = Bus.configure()
  .withLogger(() => silentLogger)
  .withTransport(
    new RabbitMqTransport({
      queueName: QUEUE_NAME!,
      deadLetterQueueName: `${QUEUE_NAME}-dead-letter`,
      connectionString: RABBITMQ_URL!
    })
  )
  .withPersistence(
    new PostgresPersistence({
      connection: { connectionString: POSTGRES_URL },
      schemaName: 'interrupted_service'
    })
  )
  .withOutbox()
  .withHandler(
    handlerFor(InterruptedCommand, async () => {
      // As one Ctrl+C does that a process manager passes on
      process.kill(process.pid, signal)
      await sleep(20)
      process.kill(process.pid, signal)
      await sleep(500)
      process.exitCode = 0
    })
  )
  .withAutoProvision()
  .build()

// Unless the handler finishes
process.exitCode = 1
await bus.initialize()
await bus.start()
await bus.send(InterruptedCommand())
