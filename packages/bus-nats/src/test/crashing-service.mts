import { NatsTransport } from '@node-ts/bus-nats'
import { runCrashingService } from '@node-ts/bus-test'

const { QUEUE_NAME, CONCURRENCY, PREFIX, NATS_URL, ACK_WAIT_MS } = process.env

await runCrashingService(
  new NatsTransport({
    queueName: QUEUE_NAME!,
    prefix: PREFIX,
    connection: { servers: NATS_URL },
    ackWaitMs: Number(ACK_WAIT_MS ?? 3_000)
  }),
  Number(CONCURRENCY)
)
