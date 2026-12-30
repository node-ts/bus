import { PostgresPersistence, postgresTransaction } from '@node-ts/bus-postgres'
import { runFrozenService } from '@node-ts/bus-test'

const { SCHEMA_NAME, CONNECTION_STRING } = process.env

await runFrozenService(
  new PostgresPersistence({
    schemaName: SCHEMA_NAME!,
    connection: { connectionString: CONNECTION_STRING }
  }),
  async ctx => postgresTransaction(ctx).query('select 1')
)
