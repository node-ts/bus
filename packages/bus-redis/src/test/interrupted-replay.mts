import { RedisTransport } from '@node-ts/bus-redis'
import { runInterruptedReplay } from '@node-ts/bus-test'

const { QUEUE_NAME, KEY_PREFIX, CONNECTION_STRING } = process.env

await runInterruptedReplay(
  new RedisTransport({
    queueName: QUEUE_NAME!,
    keyPrefix: KEY_PREFIX,
    connection: { url: CONNECTION_STRING }
  })
)
