import { ServiceBusAdministrationClient } from '@azure/service-bus'
import { Bus, handlerFor, Logger } from '@node-ts/bus-core'
import {
  CrashTestCommand,
  ServerAddress,
  transportConnectionTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { Agent } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { Mock } from 'typemoq'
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

  const createTransport = ({ host, port }: ServerAddress) => {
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
  }

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(broker).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(broker, createTransport, {
    // Without noticesFrozenBroker, since the client only notices after about two minutes
    confidential: ['RootManageSharedAccessKey', 'SAS_KEY_VALUE']
  })

  describe('when the queue does not exist', () => {
    it('should not be ready until it does', async () => {
      const queueName = `bus-asb-health-${randomUUID()}`
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new AzureServiceBusTransport(
            {
              connectionString: emulatorConnectionString(
                String(broker.port),
                broker.host
              ),
              queueName
            },
            undefined,
            administrationClient
          )
        )
        .withResourceVerification(false)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await sut.initialize()
      await sut.start()
      while (!sut.health().transport.code) {
        await setTimeout(50)
      }
      const health = sut.health()
      expect(health).toMatchObject({
        live: true,
        ready: false,
        transport: { status: 'down', code: 'MessagingEntityNotFound' }
      })
      const shown = JSON.stringify(health)
      expect(shown).not.toContain(queueName)
      expect(shown).not.toContain(broker.host)

      await administrationClient.createQueue(queueName)
      while (!sut.health().ready) {
        await setTimeout(50)
      }
      await sut.dispose()
      await administrationClient.deleteQueue(queueName)
    }, 120_000)
  })
})
