import { ServerAddress, transportConnectionTests } from '@node-ts/bus-test'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorAddress
} from './test'

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  const createTransport = (server: ServerAddress) =>
    new GooglePubSubTransport(
      {
        queueName: 'bus-google-pubsub-connection-test',
        projectId,
        ackDeadlineSeconds: 3
      },
      createEmulatorClient(projectId, server)
    )

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(emulatorAddress()).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(emulatorAddress(), createTransport, {
    keepsConnecting: true,
    // google-pubsub-transport-exit.integration.ts tests that the process ends
    leavesFrozenConnections: true,
    countsAbandonedDeliveries: true,
    noticesFrozenBroker: true,
    confidential: [projectId]
  })
})
