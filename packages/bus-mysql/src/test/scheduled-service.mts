import { MysqlPersistence } from '@node-ts/bus-mysql'
import { runScheduledService } from '@node-ts/bus-test'

await runScheduledService(
  new MysqlPersistence({
    connection: { uri: process.env.MYSQL_TEST_URL },
    databaseName: `${process.env.STORE_PREFIX}${process.env.STORE}`
  })
)
