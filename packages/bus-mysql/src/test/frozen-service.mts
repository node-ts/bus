import { MysqlPersistence, mysqlTransaction } from '@node-ts/bus-mysql'
import { runFrozenService } from '@node-ts/bus-test'

const { DATABASE_NAME, MYSQL_TEST_URL } = process.env

await runFrozenService(
  new MysqlPersistence({
    databaseName: DATABASE_NAME!,
    connection: { uri: MYSQL_TEST_URL }
  }),
  async ctx => mysqlTransaction(ctx).query('select 1')
)
