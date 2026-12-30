import { messageTopicTests } from '@node-ts/bus-test'
import { AzureServiceBusTransport } from './azure-service-bus-transport'
import {
  createEmulatorAdministrationClient,
  deleteAllEntities,
  EMULATOR_CONNECTION_STRING
} from './test'

describe('AzureServiceBusTransport', () => {
  const administrationClient = createEmulatorAdministrationClient()

  beforeAll(async () => deleteAllEntities(administrationClient))
  afterAll(async () => deleteAllEntities(administrationClient))

  messageTopicTests(
    () =>
      new AzureServiceBusTransport(
        {
          connectionString: EMULATOR_CONNECTION_STRING,
          queueName: 'bus-asb-message-topics-test',
          deadLetterQueueName: 'bus-asb-message-topics-test-dead-letter'
        },
        undefined,
        administrationClient
      )
  )
})
