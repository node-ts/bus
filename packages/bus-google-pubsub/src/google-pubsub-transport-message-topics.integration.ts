import { messageTopicTests } from '@node-ts/bus-test'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { createEmulatorClient, createProjectId, deleteAll } from './test'

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  messageTopicTests(
    () =>
      new GooglePubSubTransport(
        { queueName: 'bus-message-topics-test', projectId },
        pubsub
      )
  )
})
