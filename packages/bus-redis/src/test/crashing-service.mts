import { RedisTransport } from '@node-ts/bus-redis'
import { runCrashingService } from '@node-ts/bus-test'

const { QUEUE_NAME, CONCURRENCY, KEY_PREFIX, CONNECTION_STRING } = process.env

await runCrashingService(
  new RedisTransport({
    queueName: QUEUE_NAME!,
    keyPrefix: KEY_PREFIX,
    connection: { url: CONNECTION_STRING },
    visibilityTimeoutMs: 3_000
  }),
  Number(CONCURRENCY)
)
