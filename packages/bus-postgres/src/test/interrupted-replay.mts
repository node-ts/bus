import { PostgresTransport } from '@node-ts/bus-postgres'
import { runInterruptedReplay } from '@node-ts/bus-test'

const { QUEUE_NAME, SCHEMA_NAME, CONNECTION_STRING } = process.env

await runInterruptedReplay(
  new PostgresTransport({
    queueName: QUEUE_NAME!,
    schemaName: SCHEMA_NAME,
    connection: { connectionString: CONNECTION_STRING }
  })
)
