// A module that exports a bus configuration for `bus failed --source dead-letters`, which Node runs by stripping its types
import { Bus } from '@node-ts/bus-core'
import { PostgresTransport } from '@node-ts/bus-postgres'

export default Bus.configure().withTransport(
  new PostgresTransport({
    connection: { connectionString: process.env.TEST_POSTGRES_URL! },
    schemaName: process.env.TEST_SCHEMA_NAME!,
    queueName: 'dead-letters-service'
  })
)
