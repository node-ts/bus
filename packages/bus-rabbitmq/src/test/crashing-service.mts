import { RabbitMqTransport } from '@node-ts/bus-rabbitmq'
import { runCrashingService } from '@node-ts/bus-test'

const { QUEUE_NAME, CONCURRENCY, CONNECTION_STRING } = process.env

await runCrashingService(
  new RabbitMqTransport({
    queueName: QUEUE_NAME!,
    deadLetterQueueName: `${QUEUE_NAME}-dead-letter`,
    connectionString: CONNECTION_STRING!
  }),
  Number(CONCURRENCY)
)
