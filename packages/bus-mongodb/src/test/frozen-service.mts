import { MongodbPersistence, mongoSession } from '@node-ts/bus-mongodb'
import { runFrozenService } from '@node-ts/bus-test'

const { DATABASE_NAME, CONNECTION_STRING } = process.env

await runFrozenService(
  new MongodbPersistence({
    connection: CONNECTION_STRING!,
    databaseName: DATABASE_NAME!
  }),
  async ctx => {
    const session = mongoSession(ctx)
    await session.client
      .db(DATABASE_NAME)
      .collection('orders')
      .insertOne({}, { session })
  }
)
