// What a round runs on: the transports and persistences, each with queues, topics or a schema of its own, which `remove()`
// deletes. The addresses are those of docker-compose.yml, or of the variables in test.env.
import { Agent } from 'node:http'
import { createRequire } from 'node:module'

const {
  LOCALSTACK_ENDPOINT = 'http://localhost:4566',
  RABBITMQ_URL = 'amqp://guest:guest@localhost',
  POSTGRES_URL = 'postgres://postgres:password@localhost:6432/postgres',
  MONGODB_URL = 'mongodb://localhost:27017/workflows?directConnection=true',
  REDIS_URL = 'redis://localhost:6380',
  VALKEY_URL = 'redis://localhost:6381',
  SERVICE_BUS_EMULATOR_HOST = 'localhost',
  SERVICE_BUS_EMULATOR_AMQP_PORT = '5673',
  SERVICE_BUS_EMULATOR_MANAGEMENT_PORT = '5300'
} = process.env

/**
 * Where each target is, to find its container by
 */
export const ADDRESSES = {
  rabbitmq: RABBITMQ_URL,
  postgres: POSTGRES_URL,
  redis: REDIS_URL,
  valkey: VALKEY_URL,
  sqs: LOCALSTACK_ENDPOINT,
  mongodb: MONGODB_URL,
  'azure-service-bus': `amqp://${SERVICE_BUS_EMULATOR_HOST}:${SERVICE_BUS_EMULATOR_AMQP_PORT}`
}

const namesOf = (plans, type) =>
  plans
    .flatMap(({ resources }) => resources)
    .filter(resource => resource.type === type)
    .map(({ name }) => name)

const dropSchema = async (load, schemaName) => {
  const { Client } = load('pg')
  const client = new Client({ connectionString: POSTGRES_URL })
  await client.connect()
  await client.query(`drop schema if exists "${schemaName}" cascade`)
  await client.end()
}

const createRedis = (url, load, id) => ({
  transport: new (load('@node-ts/bus-redis').RedisTransport)({
    queueName: id,
    keyPrefix: id,
    connection: { url }
  }),
  remove: async () => {
    // The driver is a dependency of the adapter, and not of the docs
    const { createClient } = createRequire(
      load.resolve('@node-ts/bus-redis/package.json')
    )('redis')
    const client = createClient({ url })
    await client.connect()
    for await (const keys of client.scanIterator({ MATCH: `${id}:*` })) {
      if (keys.length) {
        await client.unlink(keys)
      }
    }
    await client.close()
  }
})

/**
 * Creates the transport of a round
 * @param load loads a package of the checkout that's measured
 * @param id a name that no other round has
 * @returns the transport, a function that deletes what `plans` made, and on SQS, how many requests were made of each kind
 */
export const TRANSPORTS = {
  memory: load => ({
    transport: new (load('@node-ts/bus-core').InMemoryQueue)(),
    remove: async () => undefined
  }),

  rabbitmq: (load, id) => ({
    transport: new (load('@node-ts/bus-rabbitmq').RabbitMqTransport)({
      queueName: id,
      deadLetterQueueName: `${id}-dead-letter`,
      connectionString: RABBITMQ_URL
    }),
    remove: async plans => {
      const connection = await load('amqplib').connect(RABBITMQ_URL)
      const channel = await connection.createChannel()
      for (const queue of namesOf(plans, 'rabbitmq-queue')) {
        await channel.deleteQueue(queue)
      }
      // Others may use an exchange that isn't named after this round
      for (const exchange of namesOf(plans, 'rabbitmq-exchange')) {
        if (exchange.startsWith(id)) {
          await channel.deleteExchange(exchange)
        }
      }
      await connection.close()
    }
  }),

  postgres: (load, id) => ({
    transport: new (load('@node-ts/bus-postgres').PostgresTransport)({
      queueName: id,
      schemaName: id,
      connection: { connectionString: POSTGRES_URL, max: 60 }
    }),
    remove: async () => dropSchema(load, id)
  }),

  redis: createRedis.bind(undefined, REDIS_URL),

  valkey: createRedis.bind(undefined, VALKEY_URL),

  'azure-service-bus': (load, id) => {
    const { ServiceBusClient, ServiceBusAdministrationClient } =
      load('@azure/service-bus')
    const connectTo = port =>
      `Endpoint=sb://${SERVICE_BUS_EMULATOR_HOST}:${port};SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`
    const client = new ServiceBusClient(
      connectTo(SERVICE_BUS_EMULATOR_AMQP_PORT)
    )
    const administration = new ServiceBusAdministrationClient(
      connectTo(SERVICE_BUS_EMULATOR_MANAGEMENT_PORT)
    )
    return {
      transport: new (load(
        '@node-ts/bus-azure-service-bus'
      ).AzureServiceBusTransport)(
        { queueName: id, deadLetterQueueName: `${id}-dead-letter` },
        client,
        administration
      ),
      remove: async plans => {
        await client.close()
        for (const topic of namesOf(plans, 'azure-service-bus-topic')) {
          await administration.deleteTopic(topic)
        }
        for (const queue of namesOf(plans, 'azure-service-bus-queue')) {
          await administration.deleteQueue(queue)
        }
      }
    }
  },

  sqs: (load, id) => {
    const { SQSClient, DeleteQueueCommand } = load('@aws-sdk/client-sqs')
    const { SNSClient, DeleteTopicCommand } = load('@aws-sdk/client-sns')
    const region = 'us-east-1'
    const options = {
      region,
      // Always LocalStack, never the account of whoever runs this
      endpoint: LOCALSTACK_ENDPOINT,
      credentials: { accessKeyId: 'dummy', secretAccessKey: 'dummy' },
      requestHandler: { httpAgent: new Agent({ keepAlive: true }) }
    }
    const requests = {}
    const count = client => {
      const send = client.send.bind(client)
      client.send = async (command, ...rest) => {
        const action = command.constructor.name.replace('Command', '')
        requests[action] = (requests[action] ?? 0) + 1
        return send(command, ...rest)
      }
      return client
    }
    const sqs = count(new SQSClient(options))
    const sns = count(new SNSClient(options))
    const transport = new (load('@node-ts/bus-sqs').SqsTransport)(
      {
        awsRegion: region,
        awsAccountId: '000000000000',
        queueName: id,
        deadLetterQueueName: `${id}-dead-letter`,
        waitTimeSeconds: 2
      },
      sqs,
      sns
    )
    return {
      transport,
      requests,
      remove: async plans => {
        for (const QueueUrl of [
          transport.queueUrl,
          transport.deadLetterQueueUrl
        ]) {
          await sqs.send(new DeleteQueueCommand({ QueueUrl }))
        }
        for (const TopicArn of namesOf(plans, 'sns-topic')) {
          await sns.send(new DeleteTopicCommand({ TopicArn }))
        }
      }
    }
  }
}

/**
 * Creates the persistence of a round
 * @param load loads a package of the checkout that's measured
 * @param id a name that no other round has
 */
export const PERSISTENCES = {
  memory: load => ({
    persistence: new (load('@node-ts/bus-core').InMemoryPersistence)(),
    remove: async () => undefined
  }),

  postgres: (load, id) => ({
    persistence: new (load('@node-ts/bus-postgres').PostgresPersistence)({
      schemaName: id,
      connection: { connectionString: POSTGRES_URL, max: 20 }
    }),
    remove: async () => dropSchema(load, id)
  }),

  mongodb: (load, id) => ({
    persistence: new (load('@node-ts/bus-mongodb').MongodbPersistence)({
      connection: MONGODB_URL,
      databaseName: id
    }),
    remove: async () => {
      const { MongoClient } = load('mongodb')
      const client = await MongoClient.connect(MONGODB_URL)
      await client.db(id).dropDatabase()
      await client.close()
    }
  })
}
