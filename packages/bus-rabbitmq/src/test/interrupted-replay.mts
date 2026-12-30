import {
  RabbitMqTransport,
  type RabbitMqQueueType
} from '@node-ts/bus-rabbitmq'
import { runInterruptedReplay } from '@node-ts/bus-test'

const {
  QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME,
  QUEUE_TYPE,
  CONNECTION_STRING,
  MANAGEMENT_URL
} = process.env

await runInterruptedReplay(
  new RabbitMqTransport({
    queueName: QUEUE_NAME!,
    deadLetterQueueName: DEAD_LETTER_QUEUE_NAME,
    queueType: QUEUE_TYPE as RabbitMqQueueType,
    connectionString: CONNECTION_STRING!,
    managementUrl: MANAGEMENT_URL
  })
)
