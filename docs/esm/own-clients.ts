// Only compiled, by `pnpm docs:typecheck`: every package that takes a client accepts the application's own
import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'
import {
  ServiceBusAdministrationClient,
  ServiceBusClient
} from '@azure/service-bus'
import { PubSub } from '@google-cloud/pubsub'
import { AzureServiceBusTransport } from '@node-ts/bus-azure-service-bus'
import { HandlerContext } from '@node-ts/bus-core'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'
import {
  MongodbPersistence,
  mongoSession,
  mongoTestSession
} from '@node-ts/bus-mongodb'
import { MysqlPersistence, mysqlTransaction } from '@node-ts/bus-mysql'
import { PostgresPersistence, PostgresTransport } from '@node-ts/bus-postgres'
import { SqsTransport } from '@node-ts/bus-sqs'
import { ClientSession, MongoClient } from 'mongodb'
import { createPool, RowDataPacket } from 'mysql2/promise'
import { Pool } from 'pg'

export const azureServiceBus = new AzureServiceBusTransport(
  { queueName: 'orders-service' },
  new ServiceBusClient('Endpoint=sb://localhost'),
  new ServiceBusAdministrationClient('Endpoint=sb://localhost')
)

export const googlePubSub = new GooglePubSubTransport(
  { queueName: 'orders-service' },
  new PubSub({ projectId: 'orders' })
)

export const sqs = new SqsTransport(
  { queueName: 'orders-service' },
  new SQSClient(),
  new SNSClient()
)

const pool = new Pool()
export const postgresTransport = new PostgresTransport(
  { connection: {}, schemaName: 'bus', queueName: 'orders-service' },
  pool
)
export const postgresPersistence = new PostgresPersistence(
  { connection: {}, schemaName: 'workflows' },
  pool
)

export const mysql = new MysqlPersistence(
  { connection: {}, databaseName: 'workflows' },
  createPool({})
)
export const readOrders = async (ctx: HandlerContext) => {
  const [rows] = await mysqlTransaction(ctx).query<RowDataPacket[]>(
    'select * from orders'
  )
  return rows
}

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
