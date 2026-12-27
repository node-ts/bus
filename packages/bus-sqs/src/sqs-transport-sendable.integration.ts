import { SNSClient } from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  InMemoryPersistence,
  Logger,
  MessageFailure
} from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { SqsMessageAttributes, SqsTransport } from './sqs-transport'
import { messageTypes, TestSendableAnswer, TestSendableRequest } from './test'

jest.setTimeout(60_000)

const AWS_REGION = process.env.AWS_REGION!
const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const resourcePrefix = 'integration-bus-sqs-sendable'
const MAX_ATTEMPTS = 2
const NUM_REQUESTS = 5
const NUM_SCHEDULED = 5

/**
 * What the envelope of a request can hold that SNS refuses, with what the failure names
 */
const requests: [string, SqsMessageAttributes, string][] = [
  [
    'a sticky attribute named a b',
    { 'stickyAttributes.a b': { Type: 'String', Value: 'x' } },
    'its sticky attribute "a b"'
  ],
  [
    'a correlation id with an emoji',
    { correlationId: { Type: 'String', Value: '😀' } },
    'its correlationId'
  ],
  [
    'a sticky attribute with a value of []',
    {
      'stickyAttributes.empty': {
        Type: 'String',
        Value: [] as unknown as string
      }
    },
    'its sticky attribute "empty" is empty'
  ]
]

describe('SqsTransport requests with attributes SNS refuses', () => {
  const clientConfiguration = {
    endpoint: LOCALSTACK_ENDPOINT,
    region: AWS_REGION
  }
  const sqs = new SQSClient(clientConfiguration)
  const events = new EventEmitter()
  const logger = Mock.ofType<Logger>()
  const failures: MessageFailure[] = []
  const answers: string[] = []
  const isScheduled = (id: string) => id.startsWith('scheduled')
  let transport: SqsTransport
  let bus: BusInstance

  /**
   * Puts a request straight on the queue, since a bus can't send it
   */
  const sendRequest = async (
    message: TestSendableRequest,
    attributes: SqsMessageAttributes
  ) =>
    sqs.send(
      new SendMessageCommand({
        QueueUrl: transport.queueUrl,
        MessageBody: JSON.stringify({
          Type: 'Notification',
          Message: JSON.stringify(message),
          MessageAttributes: {
            messageId: { Type: 'String', Value: randomUUID() },
            replyTo: { Type: 'String', Value: transport.returnAddress! },
            ...attributes
          }
        })
      })
    )

  const readDeadLetters = async (count: number) => {
    const read: MessageFailure[] = []
    while (read.length < count) {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: transport.deadLetterQueueUrl,
          WaitTimeSeconds: 5,
          MaxNumberOfMessages: 10,
          VisibilityTimeout: 600,
          MessageAttributeNames: ['All']
        })
      )
      read.push(
        ...Messages.map(message =>
          fromFailureHeader(
            message.MessageAttributes?.[FAILURE_HEADER]?.StringValue
          )!
        )
      )
    }
    return read
  }

  beforeAll(async () => {
    transport = new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: process.env.AWS_ACCOUNT_ID!,
        queueName: `${resourcePrefix}-test`,
        deadLetterQueueName: `${resourcePrefix}-dead-letter`,
        waitTimeSeconds: 1
      },
      sqs,
      new SNSClient(clientConfiguration)
    )
    bus = Bus.configure()
      .withAutoProvision()
      .withLogger(() => logger.object)
      .withMessageTypes(messageTypes)
      .withTransport(transport)
      .withPersistence(new InMemoryPersistence())
      .withOutbox()
      .withConcurrency(5)
      .withRecoverability(
        defaultRecoverability({ maxAttempts: MAX_ATTEMPTS, delay: 1 })
      )
      .withHandler(
        handlerFor(
          TestSendableRequest,
          async ({ id, isReplied }, _attributes, ctx) =>
            isReplied
              ? ctx.reply(new TestSendableAnswer(id))
              : ctx.publish(new TestSendableAnswer(id))
        )
      )
      .withHandler(
        handlerFor(TestSendableAnswer, ({ id }) => {
          answers.push(id)
          events.emit(id)
          if (answers.filter(isScheduled).length === NUM_SCHEDULED) {
            events.emit('scheduled')
          }
        })
      )
      .build()
    await bus.initialize()
    await bus.start()

    const allScheduled = once(events, 'scheduled')
    for (let i = 0; i < NUM_REQUESTS; i++) {
      for (const [, attributes] of requests) {
        await sendRequest(
          new TestSendableRequest(randomUUID(), false),
          attributes
        )
      }
      await bus.publish(new TestSendableAnswer(`scheduled-${i}`), {
        deliverAfter: 1_000
      })
    }
    failures.push(...(await readDeadLetters(NUM_REQUESTS * requests.length)))
    await allScheduled
  })

  afterAll(async () => {
    await bus.dispose()
    for (const QueueUrl of [transport.queueUrl, transport.deadLetterQueueUrl]) {
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  it.each(requests)(
    'should dead-letter each request with %s once it is out of attempts',
    (_, _attributes, problem) => {
      expect(
        failures.filter(({ error }) => error.message.includes(problem))
      ).toEqual(
        new Array(NUM_REQUESTS).fill(
          expect.objectContaining({
            error: expect.objectContaining({ name: 'MessageNotSendable' }),
            failedAttempts: MAX_ATTEMPTS
          })
        )
      )
    }
  )

  it('should never pause scheduled messages, and send only those', () => {
    expect(answers).toHaveLength(NUM_SCHEDULED)
    expect(answers.every(isScheduled)).toEqual(true)
    logger.verify(
      l =>
        l.warn(
          It.is<string>(message => message.startsWith('Paused')),
          It.isAny()
        ),
      Times.never()
    )
  })

  it('should still send a reply that inherits a sticky attribute named a b', async () => {
    const id = randomUUID()
    const replied = once(events, id)
    await sendRequest(new TestSendableRequest(id, true), requests[0][1])
    await replied
    expect(answers.filter(answer => answer === id)).toHaveLength(1)
  })
})
