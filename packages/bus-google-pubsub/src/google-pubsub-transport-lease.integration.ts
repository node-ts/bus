import { transportLeaseTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorHost
} from './test'

const LEASE_SECONDS = 2

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  transportLeaseTests(
    queueName =>
      new GooglePubSubTransport(
        { queueName, projectId, ackDeadlineSeconds: LEASE_SECONDS },
        pubsub
      ),
    LEASE_SECONDS * 1_000,
    join(__dirname, 'test/crashing-service.mts'),
    {
      PUBSUB_EMULATOR_HOST: emulatorHost,
      PROJECT_ID: projectId,
      ACK_DEADLINE_SECONDS: String(LEASE_SECONDS)
    }
  )
})
