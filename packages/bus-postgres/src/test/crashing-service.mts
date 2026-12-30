import { PostgresTransport } from '@node-ts/bus-postgres'
import { runCrashingService } from '@node-ts/bus-test'

const {
  QUEUE_NAME,
  CONCURRENCY,
  SCHEMA_NAME,
  CONNECTION_STRING,
  VISIBILITY_TIMEOUT_MS
} = process.env

await runCrashingService(
  new PostgresTransport({
    queueName: QUEUE_NAME!,
    schemaName: SCHEMA_NAME!,
    connection: { connectionString: CONNECTION_STRING },
    visibilityTimeoutMs: Number(VISIBILITY_TIMEOUT_MS ?? 3_000)
  }),
  Number(CONCURRENCY)
)
