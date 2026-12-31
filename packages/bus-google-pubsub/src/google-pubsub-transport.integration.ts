import { FAILURE_HEADER, fromFailureHeader } from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { TestSystemMessage, transportTests } from '@node-ts/bus-test'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { toMessageAttributes } from './message-attributes'
import {
  createEmulatorClient,
  createProjectId,
  deleteAll,
  takeAll
} from './test'

jest.setTimeout(60_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport', () => {
  const systemMessageTopic = 'system-messages'
  const sut = new GooglePubSubTransport(
    {
      queueName: '@node-ts/bus-google-pubsub-test',
      deadLetterQueueName: '@node-ts/bus-google-pubsub-test-dlq',
      projectId
    },
    pubsub
  )

  beforeAll(async () => {
    await pubsub.createTopic(systemMessageTopic)
  })

  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  /**
   * Text that takes a number of attributes once it's JSON
   */
  const filling = (attributeCount: number) => ({
    large: 'x'.repeat(attributeCount * 1_024 - '{"large":""}'.length)
  })
  // Of the 88 attributes, messageId, correlationId, sentAt and replyTo take four. A handler's send also has no others.
  const accepted = [filling(84), { 'a name with spaces: ä': 'ünï'.repeat(500) }]
  const refused = [
    { large: `${filling(84).large}x` },
    { large: 'ä'.repeat(50_000) }
  ]

  transportTests(
    sut,
    async systemMessage => {
      await pubsub.topic(systemMessageTopic).publishMessage({
        json: new TestSystemMessage(),
        attributes: { attributes: JSON.stringify({ systemMessage }) }
      })
    },
    systemMessageTopic,
    async () =>
      (
        await takeAll(
          pubsub,
          `projects/${projectId}/subscriptions/node-ts-bus-google-pubsub-test-dlq.dlq`
        )
      ).map(({ data, attributes }) => ({
        message: JSON.parse(data.toString()) as Message,
        attributes: toMessageAttributes(attributes),
        failure: fromFailureHeader(attributes[FAILURE_HEADER])
      })),
    { accepted, refused },
    { reportsUnreadableMessages: true }
  )
})
