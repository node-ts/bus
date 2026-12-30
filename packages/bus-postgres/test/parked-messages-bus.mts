// A module that exports a bus configuration for `bus failed`, which Node runs by stripping its types
import { Bus, InMemoryQueue } from '@node-ts/bus-core'
import { PostgresPersistence } from '@node-ts/bus-postgres'

export default Bus.configure()
  .withTransport(new InMemoryQueue())
  .withPersistence(
    new PostgresPersistence({
      connection: { connectionString: process.env.TEST_POSTGRES_URL! },
      schemaName: process.env.TEST_SCHEMA_NAME!
    })
  )
  .withDelayedDelivery({ parkAfterRefusals: 1 })
