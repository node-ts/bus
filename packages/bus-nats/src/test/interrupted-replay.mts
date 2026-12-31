import { NatsTransport } from '@node-ts/bus-nats'
import { runInterruptedReplay } from '@node-ts/bus-test'

const { QUEUE_NAME, PREFIX, NATS_URL } = process.env

await runInterruptedReplay(
  new NatsTransport({
    queueName: QUEUE_NAME!,
    prefix: PREFIX,
    connection: { servers: NATS_URL }
  })
)
