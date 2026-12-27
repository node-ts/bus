import {
  ServiceBusAdministrationClient,
  ServiceBusClient,
  ServiceBusClientOptions
} from '@azure/service-bus'
import { startTcpProxy, TcpProxy } from './tcp-proxy'

// Overridable so CI and contributors can point at an emulator elsewhere. The defaults match docker-compose.yml.
const EMULATOR_HOST = process.env.SERVICE_BUS_EMULATOR_HOST || 'localhost'
const EMULATOR_AMQP_PORT = process.env.SERVICE_BUS_EMULATOR_AMQP_PORT || '5673'
const EMULATOR_MANAGEMENT_PORT =
  process.env.SERVICE_BUS_EMULATOR_MANAGEMENT_PORT || '5300'

/**
 * The emulator's fixed development connection string, for the given port
 */
const emulatorConnectionString = (port: string, host = EMULATOR_HOST) =>
  `Endpoint=sb://${host}:${port};SharedAccessKeyName=RootManageSharedAccessKey;SharedAccessKey=SAS_KEY_VALUE;UseDevelopmentEmulator=true;`

/**
 * The connection string for sending and receiving over AMQP
 */
export const EMULATOR_CONNECTION_STRING =
  emulatorConnectionString(EMULATOR_AMQP_PORT)

/**
 * Creates a client for the emulator. The emulator allows 10 connections, and each client is one, so tests share a
 * client between transports.
 */
export const createEmulatorClient = () =>
  new ServiceBusClient(EMULATOR_CONNECTION_STRING)

/**
 * Starts a proxy to the emulator, so a test can cut its connections
 * @returns the proxy, and the connection string to reach the emulator through it
 */
export const startEmulatorProxy = async (): Promise<{
  proxy: TcpProxy
  connectionString: string
}> => {
  const proxy = await startTcpProxy(EMULATOR_HOST, Number(EMULATOR_AMQP_PORT))
  return {
    proxy,
    connectionString: emulatorConnectionString(String(proxy.port), 'localhost')
  }
}

/**
 * Creates a client that reaches the emulator through a proxy, so a test can cut its connection
 * @param options the client's options, such as to have it retry sooner than after 30 seconds
 */
export const createProxiedEmulatorClient = async (
  options?: ServiceBusClientOptions
): Promise<{
  client: ServiceBusClient
  proxy: TcpProxy
}> => {
  const { proxy, connectionString } = await startEmulatorProxy()
  const client = new ServiceBusClient(connectionString, options)
  return { client, proxy }
}

/**
 * Creates an administration client for the emulator's management API, which is on its own port
 */
export const createEmulatorAdministrationClient = () =>
  new ServiceBusAdministrationClient(
    emulatorConnectionString(EMULATOR_MANAGEMENT_PORT)
  )

/**
 * Deletes every topic and queue in the emulator's namespace, which holds at most 50
 * @param administrationClient a client for the emulator's management API
 */
export const deleteAllEntities = async (
  administrationClient: ServiceBusAdministrationClient
): Promise<void> => {
  const topics: string[] = []
  for await (const topic of administrationClient.listTopics()) {
    topics.push(topic.name)
  }
  const queues: string[] = []
  for await (const queue of administrationClient.listQueues()) {
    queues.push(queue.name)
  }
  // Subscriptions forward to queues, so topics go first
  await Promise.all(
    topics.map(async name => administrationClient.deleteTopic(name))
  )
  await Promise.all(
    queues.map(async name => administrationClient.deleteQueue(name))
  )
}
