// Only compiled, by `pnpm docs:typecheck`: as a CommonJS application, which gets a dependency's types for `require`
import { HandlerContext } from '@node-ts/bus-core'
import {
  MongodbPersistence,
  mongoSession,
  mongoTestSession
} from '@node-ts/bus-mongodb'
import { ClientSession, MongoClient } from 'mongodb'

const mongoClient = new MongoClient('mongodb://localhost')
export const mongodb = new MongodbPersistence(
  { connection: 'mongodb://localhost', databaseName: 'workflows' },
  mongoClient
)

// A handler's session is one of the application's driver
export const saveOrder = async (ctx: HandlerContext) => {
  const session: ClientSession = mongoSession(ctx)
  await mongoClient.db().collection('orders').insertOne({}, { session })
}
export const testTransaction = mongoTestSession(mongoClient.startSession())
