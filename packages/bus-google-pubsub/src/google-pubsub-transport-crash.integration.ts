import { FAILURE_HEADER, fromFailureHeader } from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { transportCrashTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { toMessageAttributes } from './message-attributes'
import {
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorHost,
  takeAll
} from './test'

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  transportCrashTests(
    queueName =>
      new GooglePubSubTransport(
        { queueName, projectId, ackDeadlineSeconds: 3 },
        pubsub
      ),
    join(__dirname, 'test/crashing-service.mts'),
    { PUBSUB_EMULATOR_HOST: emulatorHost, PROJECT_ID: projectId },
    async () =>
      (
        await takeAll(
          pubsub,
          `projects/${projectId}/subscriptions/dead-letter.dlq`
        )
      ).map(({ data, attributes }) => ({
        message: JSON.parse(data.toString()) as Message,
        attributes: toMessageAttributes(attributes),
        headers: attributes,
        failure: fromFailureHeader(attributes[FAILURE_HEADER])
      }))
  )
})
