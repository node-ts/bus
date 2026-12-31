import { Bus } from '@node-ts/bus-core'
import { MysqlConfiguration, MysqlPersistence } from '@node-ts/bus-mysql'
import { messageTypes } from './message-types.generated.js'
import { fulfilmentWorkflow } from './workflows/fulfilment-workflow.js'

const mysqlConfiguration: MysqlConfiguration = {
  // Passed to createPool() of mysql2
  connection: {
    uri: 'mysql://root:password@localhost:3306/shop',
    // Lets mysql2 log in to MySQL 8.4 without TLS. Leave it out in production, and set `ssl` instead.
    allowPublicKeyRetrieval: true,
    connectionLimit: 10
  },
  databaseName: 'workflows'
}
const mysqlPersistence = new MysqlPersistence(mysqlConfiguration)

const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withPersistence(mysqlPersistence)
  .withWorkflow(fulfilmentWorkflow)
  // For local development: creates a table, and indexes for its lookups, for each workflow state when the bus
  // initializes. In production, create them at deploy time with `bus provision` instead.
  .withAutoProvision()
  .build()

await bus.initialize()
await bus.start()
