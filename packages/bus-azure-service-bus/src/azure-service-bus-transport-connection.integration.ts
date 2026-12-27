import { ServiceBusAdministrationClient } from '@azure/service-bus'
import { ServerAddress, transportConnectionTests } from '@node-ts/bus-test'
import { Agent } from 'node:http'
import { AzureServiceBusTransport } from './azure-service-bus-transport'
import {
  createEmulatorAdministrationClient,
  deleteAllEntities,
  emulatorConnectionString,
  startEmulatorOnOnePort
} from './test'

describe('AzureServiceBusTransport', () => {
  const agent = new Agent({ keepAlive: false })
  const administrationClient = createEmulatorAdministrationClient()
  // Its port is only known once it's listening
  const broker: ServerAddress = { host: '127.0.0.1', port: 0 }
  let closeBroker: () => Promise<void>

  beforeAll(async () => {
    await deleteAllEntities(administrationClient)
    const { port, close } = await startEmulatorOnOnePort()
    broker.port = port
    closeBroker = close
  })

  afterAll(async () => {
    await closeBroker()
    await deleteAllEntities(administrationClient)
  })

  transportConnectionTests(broker, ({ host, port }) => {
    const connectionString = emulatorConnectionString(String(port), host)
    const proxiedAdministrationClient = new ServiceBusAdministrationClient(
      connectionString
    )
    // The idle connections that a client keeps don't keep a process running, so only those of requests count
    proxiedAdministrationClient.pipeline.addPolicy({
      name: 'withoutKeepAlive',
      sendRequest: async (request, next) => {
        request.agent = agent
        return next(request)
      }
    })
    return new AzureServiceBusTransport(
      {
        connectionString,
        queueName: 'bus-asb-connection-test',
        deadLetterQueueName: 'bus-asb-connection-test-dead-letter',
        lockDuration: 'PT5S'
      },
      undefined,
      proxiedAdministrationClient
    )
  })
})
