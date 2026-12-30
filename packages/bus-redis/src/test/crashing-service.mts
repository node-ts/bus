import { RedisTransport } from '@node-ts/bus-redis'
import { runCrashingService } from '@node-ts/bus-test'

const {
  QUEUE_NAME,
  CONCURRENCY,
  KEY_PREFIX,
  CONNECTION_STRING,
  VISIBILITY_TIMEOUT_MS
} = process.env

await runCrashingService(
  new RedisTransport({
    queueName: QUEUE_NAME!,
    keyPrefix: KEY_PREFIX,
    connection: { url: CONNECTION_STRING },
    visibilityTimeoutMs: Number(VISIBILITY_TIMEOUT_MS ?? 3_000)
  }),
  Number(CONCURRENCY)
)
