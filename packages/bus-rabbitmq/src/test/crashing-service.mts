import {
  RabbitMqTransport,
  type RabbitMqQueueType
} from '@node-ts/bus-rabbitmq'
import { runCrashingService } from '@node-ts/bus-test'

const { QUEUE_NAME, QUEUE_TYPE, CONCURRENCY, CONNECTION_STRING } = process.env

await runCrashingService(
  new RabbitMqTransport({
    queueName: `${QUEUE_NAME}-${QUEUE_TYPE}`,
    queueType: QUEUE_TYPE as RabbitMqQueueType,
    deadLetterQueueName: `${QUEUE_NAME}-${QUEUE_TYPE}-dead-letter`,
    connectionString: CONNECTION_STRING!
  }),
  Number(CONCURRENCY)
)
