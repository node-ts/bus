import { SNSClient } from '@aws-sdk/client-sns'
import {
  DeleteMessageCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  Message as SqsMessage
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  BusMiddleware,
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader,
  HandlerDispatchRejected,
  handlerFor,
  HandlerNotRegistered,
  Logger,
  MessageFailure,
  ReceivedBatch,
  ReceivedMessageFailure,
  ReceivedMessageReturnedToQueue,
  sleep,
  TransportMessage,
  UnhandledMessagesOptions
} from '@node-ts/bus-core'
import { SqsTransport, SqsTransportConfiguration } from '@node-ts/bus-sqs'
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda'
import { Mock } from 'typemoq'
import { BusSqsLambdaReceiver } from './bus-sqs-lambda-receiver'
import { BusSqsLambdaReceiverConfiguration } from './bus-sqs-lambda-receiver-configuration'
import { SqsLambdaRecord } from './sqs-lambda-record'
import {
  messageTypes,
  TestCommand,
  TestCommandOutcome,
  toLambdaRecord,
  UnhandledCommand,
  UnrecoverableTestError
} from './test'

jest.setTimeout(60000)

// Overridable so CI and contributors can point at LocalStack on a different host/port
const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const AWS_REGION = process.env.AWS_REGION!
const AWS_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID!

/**
 * How long a record read by the simulated Lambda stays invisible. Records that fail without being returned
 * reappear once it expires, as they do when a real Lambda invocation fails.
 */
const VISIBILITY_TIMEOUT_SECONDS = 2
const MESSAGE_WAIT_MS = 10000
/**
 * How long a message that's never handled may take to be dead-lettered
 */
const DEAD_LETTER_WAIT_MS = 30_000

// Retried messages become visible again straight away so the test doesn't wait on the retry backoff
const recoverability = defaultRecoverability({
  delay: 0,
  unrecoverable: [UnrecoverableTestError]
})

const sqs = new SQSClient({ endpoint: LOCALSTACK_ENDPOINT, region: AWS_REGION })
const sns = new SNSClient({ endpoint: LOCALSTACK_ENDPOINT, region: AWS_REGION })

interface ReadMessage {
  id: string
  sqsMessage: SqsMessage
}

/**
 * Waits until `count` messages can be received, for `waitMs` at most
 */
const untilArrived = async (
  queueUrl: string | undefined,
  { count, waitMs }: { count: number; waitMs: number }
): Promise<void> => {
  const deadline = Date.now() + waitMs
  let numArrived = 0
  while (numArrived < count && Date.now() < deadline) {
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessages']
      })
    )
    numArrived = Number(Attributes?.ApproximateNumberOfMessages)
    if (numArrived < count) {
      await sleep(50)
    }
  }
}

/**
 * Reads messages from the queue until `count` have arrived, or until `waitMs` passes when no count is given. Several are
 * only read once they're all there, or the first could be read twice while the last is on its way.
 */
const receiveRaw = async (
  queueUrl: string | undefined,
  { count, waitMs }: { count?: number; waitMs: number }
): Promise<SqsMessage[]> => {
  if (count !== undefined && count > 1) {
    await untilArrived(queueUrl, { count, waitMs })
  }
  const messages: SqsMessage[] = []
  const deadline = Date.now() + waitMs
  while (
    Date.now() < deadline &&
    (count === undefined || messages.length < count)
  ) {
    const { Messages = [] } = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: 10,
        WaitTimeSeconds: 1,
        VisibilityTimeout: VISIBILITY_TIMEOUT_SECONDS,
        MessageSystemAttributeNames: ['All'],
        MessageAttributeNames: ['All']
      })
    )
    messages.push(...Messages)
  }
  return messages
}

/**
 * Reads messages as `receiveRaw` does, with the id of the bus message in each one's SNS envelope
 */
const readMessages = async (
  queueUrl: string | undefined,
  options: { count?: number; waitMs: number }
): Promise<ReadMessage[]> =>
  (await receiveRaw(queueUrl, options)).map(sqsMessage => ({
    id: JSON.parse(JSON.parse(sqsMessage.Body!).Message).id,
    sqsMessage
  }))

const deleteMessages = async (
  queueUrl: string | undefined,
  messages: SqsMessage[]
) =>
  Promise.all(
    messages.map(message =>
      sqs.send(
        new DeleteMessageCommand({
          QueueUrl: queueUrl,
          ReceiptHandle: message.ReceiptHandle
        })
      )
    )
  )

/**
 * Reads every message that comes back to the queue and deletes it, returning the ids of the messages
 */
const drainQueue = async (queueUrl: string | undefined): Promise<string[]> => {
  // Wait past the visibility timeout so that failed records have had the chance to reappear
  const messages = await readMessages(queueUrl, {
    waitMs: (VISIBILITY_TIMEOUT_SECONDS + 3) * 1000
  })
  await deleteMessages(
    queueUrl,
    messages.map(m => m.sqsMessage)
  )
  return [...new Set(messages.map(m => m.id))].sort()
}

/**
 * Sends a message the bus has no handler for. That means it has no topic subscription, so it's sent straight to the
 * queue in an SNS envelope.
 */
const sendUnhandled = async (transport: SqsTransport, id: string) =>
  sqs.send(
    new SendMessageCommand({
      QueueUrl: transport.queueUrl,
      MessageBody: JSON.stringify({
        Message: JSON.stringify(new UnhandledCommand(id)),
        MessageAttributes: {}
      })
    })
  )

/**
 * Sends a batch where one message succeeds, one throws, one is returned with bus.returnMessage() and one has no
 * handler, then reads it off the real queue and returns it as a Lambda would deliver it.
 */
const sendBatch = async (
  bus: BusInstance,
  transport: SqsTransport,
  prefix: string
): Promise<{ event: SQSEvent; messages: ReadMessage[] }> => {
  await Promise.all([
    bus.send(new TestCommand(`${prefix}-succeed`, TestCommandOutcome.Succeed)),
    bus.send(new TestCommand(`${prefix}-throw`, TestCommandOutcome.Throw)),
    bus.send(new TestCommand(`${prefix}-return`, TestCommandOutcome.Return)),
    sendUnhandled(transport, `${prefix}-unhandled`)
  ])

  const messages = await readMessages(transport.queueUrl, {
    count: 4,
    waitMs: MESSAGE_WAIT_MS
  })
  return {
    event: { Records: messages.map(m => toLambdaRecord(m.sqsMessage)) },
    messages
  }
}

const buildBus = async (
  queueName: string,
  configuration?: BusSqsLambdaReceiverConfiguration,
  middleware: BusMiddleware[] = [],
  transportConfiguration: Partial<SqsTransportConfiguration> = {},
  receiver = new BusSqsLambdaReceiver(configuration),
  unhandledMessages: UnhandledMessagesOptions = { discard: false }
): Promise<{ bus: BusInstance; transport: SqsTransport }> => {
  const transport = new SqsTransport(
    {
      awsRegion: AWS_REGION,
      awsAccountId: AWS_ACCOUNT_ID,
      queueName,
      deadLetterQueueName: `${queueName}-dead-letter`,
      ...transportConfiguration
    },
    sqs,
    sns
  )
  const bus: BusInstance = Bus.configure()
    .withMessageTypes(messageTypes)
    .withTransport(transport)
    .withAutoProvision()
    .withReceiver(receiver)
    .withRecoverability(recoverability)
    .withUnhandledMessages(unhandledMessages)
    .withMiddleware(...middleware)
    .withHandler(
      handlerFor(TestCommand, async (command: TestCommand) => {
        if (command.outcome === TestCommandOutcome.Throw) {
          throw new Error('Handler failed')
        }
        if (command.outcome === TestCommandOutcome.Unrecoverable) {
          throw new UnrecoverableTestError('Handler can never succeed')
        }
        if (command.outcome === TestCommandOutcome.Return) {
          await bus.returnMessage()
        }
        if (command.outcome === TestCommandOutcome.Fail) {
          await bus.failMessage()
        }
      })
    )
    .withLogger(() => Mock.ofType<Logger>().object)
    .build()
  await bus.initialize()
  return { bus, transport }
}

/**
 * Extends the receiver as the `Receiver` docs show, reading the name of each message that failed
 */
class FailureCountingReceiver extends BusSqsLambdaReceiver {
  readonly failedMessageNames: string[] = []

  async toReceiveResult(
    failures: ReceivedMessageFailure<TransportMessage<SqsLambdaRecord>>[],
    batch: ReceivedBatch<TransportMessage<SqsLambdaRecord>>
  ): Promise<SQSBatchResponse | void> {
    failures.forEach(({ message }) =>
      this.failedMessageNames.push(message.domainMessage.$name)
    )
    await batch.deleteMessages(failures.map(({ message }) => message))
    return super.toReceiveResult(failures, batch)
  }
}

const disposeBus = async (bus: BusInstance, transport: SqsTransport) => {
  await bus.dispose()
  await sqs.send(new DeleteQueueCommand({ QueueUrl: transport.queueUrl }))
  await sqs.send(
    new DeleteQueueCommand({ QueueUrl: transport.deadLetterQueueUrl })
  )
}

describe('BusSqsLambdaReceiver', () => {
  describe('when a batch is received from a real SQS queue', () => {
    describe('with reportBatchItemFailures enabled', () => {
      const prefix = 'report'
      let bus: BusInstance
      let transport: SqsTransport
      let messages: ReadMessage[]
      let response: SQSBatchResponse
      let messagesThatCameBack: string[]
      const failedMessageIds: string[] = []

      beforeAll(async () => {
        const recordFailures: BusMiddleware = {
          incoming: async (context, next) => {
            try {
              await next()
            } catch (error) {
              failedMessageIds.push((context.message as TestCommand).id)
              throw error
            }
          }
        }
        ;({ bus, transport } = await buildBus(
          'integration-bus-sqs-lambda-report',
          { reportBatchItemFailures: true },
          [recordFailures]
        ))
        const batch = await sendBatch(bus, transport, prefix)
        messages = batch.messages

        response = await bus.receive<SQSBatchResponse>(batch.event)

        // Lambda deletes every record that isn't listed as a failure
        const failedIds = response.batchItemFailures.map(f => f.itemIdentifier)
        await deleteMessages(
          transport.queueUrl,
          messages
            .map(m => m.sqsMessage)
            .filter(m => !failedIds.includes(m.MessageId!))
        )
        messagesThatCameBack = await drainQueue(transport.queueUrl)
      })

      afterAll(async () => {
        await disposeBus(bus, transport)
      })

      it('should read the whole batch from the queue', () => {
        expect(messages.map(m => m.id).sort()).toEqual([
          `${prefix}-return`,
          `${prefix}-succeed`,
          `${prefix}-throw`,
          `${prefix}-unhandled`
        ])
      })

      it('should report the thrown, returned and unhandled records as failures', () => {
        const idsBySqsMessageId = new Map(
          messages.map(m => [m.sqsMessage.MessageId, m.id])
        )
        expect(
          response.batchItemFailures
            .map(f => idsBySqsMessageId.get(f.itemIdentifier))
            .sort()
        ).toEqual([
          `${prefix}-return`,
          `${prefix}-throw`,
          `${prefix}-unhandled`
        ])
      })

      it('should return the returned record to SQS without error, using the Lambda receipt handle', () => {
        expect([...failedMessageIds].sort()).toEqual([
          `${prefix}-throw`,
          `${prefix}-unhandled`
        ])
      })

      it('should delete the successful record and return the others to the queue', () => {
        expect(messagesThatCameBack).toEqual([
          `${prefix}-return`,
          `${prefix}-throw`,
          `${prefix}-unhandled`
        ])
      })
    })

    describe.each([
      {
        mode: 'with reportBatchItemFailures enabled',
        reportBatchItemFailures: true
      },
      {
        mode: 'without reportBatchItemFailures enabled',
        reportBatchItemFailures: false
      }
    ])('and a record cannot be read, $mode', ({ reportBatchItemFailures }) => {
      const queueName = `integration-bus-sqs-lambda-unreadable-${reportBatchItemFailures}`
      const body = '{"Records":[{"eventSource":"aws:s3"}]}'
      const dispatchedIds: string[] = []
      let bus: BusInstance
      let transport: SqsTransport
      let outcome: PromiseSettledResult<SQSBatchResponse>
      let unreadableMessageId: string
      let bodiesThatCameBack: (string | undefined)[]
      let deadLetters: SqsMessage[]

      beforeAll(async () => {
        ;({ bus, transport } = await buildBus(
          queueName,
          { reportBatchItemFailures },
          [
            {
              incoming: async (context, next) => {
                dispatchedIds.push((context.message as TestCommand).id)
                await next()
              }
            }
          ],
          { maxReceiveCount: 2 }
        ))
        const { MessageId } = await sqs.send(
          new SendMessageCommand({
            QueueUrl: transport.queueUrl,
            MessageBody: body
          })
        )
        unreadableMessageId = MessageId!
        await Promise.all(
          ['a', 'b'].map(async id =>
            bus.send(new TestCommand(id, TestCommandOutcome.Succeed))
          )
        )
        const messages = await receiveRaw(transport.queueUrl, {
          count: 3,
          waitMs: MESSAGE_WAIT_MS
        })

        ;[outcome] = await Promise.allSettled([
          bus.receive<SQSBatchResponse>({
            Records: messages.map(message => toLambdaRecord(message))
          })
        ])
        if (outcome.status === 'fulfilled') {
          // Lambda deletes every record that isn't listed as a failure
          const failedIds = outcome.value.batchItemFailures.map(
            f => f.itemIdentifier
          )
          await deleteMessages(
            transport.queueUrl,
            messages.filter(m => !failedIds.includes(m.MessageId!))
          )
        }

        // The second delivery is the last that maxReceiveCount allows. LocalStack only moves the message when it's next
        // asked for one, so the queue is read until it has.
        bodiesThatCameBack = []
        deadLetters = []
        const deadline = Date.now() + DEAD_LETTER_WAIT_MS
        while (!deadLetters.length && Date.now() < deadline) {
          const messages = await receiveRaw(transport.queueUrl, {
            count: 1,
            waitMs: 1_000
          })
          bodiesThatCameBack.push(...messages.map(({ Body }) => Body))
          deadLetters = await receiveRaw(transport.deadLetterQueueUrl, {
            count: 1,
            waitMs: 500
          })
        }
      })

      afterAll(async () => {
        await disposeBus(bus, transport)
      })

      it('should dispatch only the other records to middleware and handlers', () => {
        expect([...dispatchedIds].sort()).toEqual(['a', 'b'])
      })

      it('should fail only the unreadable record', () => {
        if (reportBatchItemFailures) {
          expect(outcome).toEqual({
            status: 'fulfilled',
            value: {
              batchItemFailures: [{ itemIdentifier: unreadableMessageId }]
            }
          })
        } else {
          expect(outcome).toMatchObject({
            status: 'rejected',
            reason: {
              name: 'Error',
              messageId: unreadableMessageId
            }
          })
        }
      })

      it('should return only the unreadable record to the queue', () => {
        expect(bodiesThatCameBack).toEqual([body])
      })

      it('should have SQS move it unchanged to the dead letter queue after maxReceiveCount receives', () => {
        expect(deadLetters.map(({ Body }) => Body)).toEqual([body])
      })
    })

    describe('and a receiver that extends it reads the messages that failed, including an unreadable record', () => {
      const queueName = 'integration-bus-sqs-lambda-unreadable-extended'
      const receiver = new FailureCountingReceiver()
      const dispatchedIds: string[] = []
      let bus: BusInstance
      let transport: SqsTransport
      let deadLetters: SqsMessage[]

      beforeAll(async () => {
        ;({ bus, transport } = await buildBus(
          queueName,
          undefined,
          [
            {
              incoming: async (context, next) => {
                dispatchedIds.push((context.message as TestCommand).id)
                await next()
              }
            }
          ],
          { maxReceiveCount: 2 },
          receiver
        ))
        await sqs.send(
          new SendMessageCommand({
            QueueUrl: transport.queueUrl,
            MessageBody: '{not json'
          })
        )
        await Promise.all(
          ['a', 'b'].map(async id =>
            bus.send(new TestCommand(id, TestCommandOutcome.Succeed))
          )
        )

        // Delivers batches as Lambda does until SQS stops returning any. Each fails, so Lambda deletes nothing.
        let messages = await receiveRaw(transport.queueUrl, {
          count: 3,
          waitMs: MESSAGE_WAIT_MS
        })
        while (messages.length) {
          await Promise.allSettled([
            bus.receive({
              Records: messages.map(message => toLambdaRecord(message))
            })
          ])
          messages = await receiveRaw(transport.queueUrl, {
            count: 1,
            waitMs: (VISIBILITY_TIMEOUT_SECONDS + 3) * 1000
          })
        }
        deadLetters = await receiveRaw(transport.deadLetterQueueUrl, {
          // Shorter than the visibility timeout, so none is read twice
          waitMs: 1_000
        })
      })

      afterAll(async () => {
        await disposeBus(bus, transport)
      })

      it('should handle the other records once', () => {
        expect([...dispatchedIds].sort()).toEqual(['a', 'b'])
      })

      it('should give the unreadable record a name on each delivery', () => {
        expect(receiver.failedMessageNames).toEqual([
          '@node-ts/bus-sqs-lambda/unreadable-record',
          '@node-ts/bus-sqs-lambda/unreadable-record'
        ])
      })

      it('should only have the unreadable record dead-lettered', () => {
        expect(deadLetters.map(({ Body }) => Body)).toEqual(['{not json'])
      })
    })

    describe('with records the recoverability policy dead-letters', () => {
      const prefix = 'dead-letter'
      let bus: BusInstance
      let transport: SqsTransport
      let response: SQSBatchResponse
      let messagesThatCameBack: string[]
      let failures: Map<string, MessageFailure | undefined>

      beforeAll(async () => {
        ;({ bus, transport } = await buildBus(
          'integration-bus-sqs-lambda-dead-letter',
          { reportBatchItemFailures: true }
        ))
        await Promise.all([
          bus.send(
            new TestCommand(
              `${prefix}-unrecoverable`,
              TestCommandOutcome.Unrecoverable
            )
          ),
          bus.send(new TestCommand(`${prefix}-fail`, TestCommandOutcome.Fail))
        ])
        const messages = await readMessages(transport.queueUrl, {
          count: 2,
          waitMs: MESSAGE_WAIT_MS
        })

        response = await bus.receive<SQSBatchResponse>({
          Records: messages.map(m => toLambdaRecord(m.sqsMessage))
        })
        messagesThatCameBack = await drainQueue(transport.queueUrl)

        const deadLetters = await readMessages(transport.deadLetterQueueUrl, {
          count: 2,
          waitMs: MESSAGE_WAIT_MS
        })
        failures = new Map(
          deadLetters.map(({ id, sqsMessage }) => [
            id,
            fromFailureHeader(
              sqsMessage.MessageAttributes?.[FAILURE_HEADER]?.StringValue
            )
          ])
        )
      })

      afterAll(async () => {
        await disposeBus(bus, transport)
      })

      it('should report them to Lambda as handled', () => {
        expect(response.batchItemFailures).toEqual([])
      })

      it('should remove them from the queue', () => {
        expect(messagesThatCameBack).toEqual([])
      })

      it('should move a record with an unrecoverable error to the dead letter queue on its first failure', () => {
        expect(failures.get(`${prefix}-unrecoverable`)).toMatchObject({
          error: {
            name: 'UnrecoverableTestError',
            message: 'Handler can never succeed'
          },
          failedAttempts: 1,
          endpoint: transport.endpointName
        })
      })

      it('should move a record failed with failMessage() to the dead letter queue', () => {
        expect(failures.get(`${prefix}-fail`)).toMatchObject({
          error: { name: 'FailMessageRequested' },
          failedAttempts: 1
        })
      })
    })

    describe('without reportBatchItemFailures enabled', () => {
      const prefix = 'batch'
      let bus: BusInstance
      let transport: SqsTransport
      let error: unknown
      let messagesThatCameBack: string[]

      beforeAll(async () => {
        ;({ bus, transport } = await buildBus(
          'integration-bus-sqs-lambda-batch'
        ))
        const { event } = await sendBatch(bus, transport, prefix)

        // Lambda deletes nothing when the invocation fails, so the receiver has to
        error = await bus.receive(event).catch(e => e)
        messagesThatCameBack = await drainQueue(transport.queueUrl)
      })

      afterAll(async () => {
        await disposeBus(bus, transport)
      })

      it('should reject with a record failure so that the Lambda invocation fails', () => {
        // The first failed record in the batch decides the error, and SQS doesn't guarantee the order
        const recordFailures = [
          HandlerDispatchRejected,
          HandlerNotRegistered,
          ReceivedMessageReturnedToQueue
        ]
        expect(recordFailures.some(failure => error instanceof failure)).toBe(
          true
        )
      })

      it('should only return the failed records to the queue', () => {
        expect(messagesThatCameBack).toEqual([
          `${prefix}-return`,
          `${prefix}-throw`,
          `${prefix}-unhandled`
        ])
      })
    })

    describe.each([
      { mode: 'by default', discard: false, idsReturned: ['old'] },
      { mode: 'with it discarded', discard: true, idsReturned: [] }
    ])(
      'without reportBatchItemFailures enabled, and only one record has no handler, $mode',
      ({ discard, idsReturned }) => {
        let bus: BusInstance
        let transport: SqsTransport
        let outcome: PromiseSettledResult<unknown>
        let idsRead: string[]
        let messagesThatCameBack: string[]

        beforeAll(async () => {
          ;({ bus, transport } = await buildBus(
            `integration-bus-sqs-lambda-unhandled-${discard}`,
            undefined,
            [],
            {},
            undefined,
            { discard }
          ))
          await bus.send(new TestCommand('new', TestCommandOutcome.Succeed))
          await sendUnhandled(transport, 'old')
          const messages = await readMessages(transport.queueUrl, {
            count: 2,
            waitMs: MESSAGE_WAIT_MS
          })
          idsRead = messages.map(({ id }) => id).sort()

          ;[outcome] = await Promise.allSettled([
            bus.receive({
              Records: messages.map(m => toLambdaRecord(m.sqsMessage))
            })
          ])
          if (outcome.status === 'fulfilled') {
            // Lambda deletes the whole batch when the invocation succeeds
            await deleteMessages(
              transport.queueUrl,
              messages.map(m => m.sqsMessage)
            )
          }
          messagesThatCameBack = await drainQueue(transport.queueUrl)
        })

        afterAll(async () => {
          await disposeBus(bus, transport)
        })

        it('should read both records in one batch', () => {
          expect(idsRead).toEqual(['new', 'old'])
        })

        it(`should ${discard ? 'succeed' : 'fail'} the invocation`, () => {
          if (discard) {
            expect(outcome.status).toEqual('fulfilled')
          } else {
            expect(outcome).toMatchObject({
              status: 'rejected',
              reason: expect.any(HandlerNotRegistered)
            })
          }
        })

        it('should not deliver the handled record again', () => {
          expect(messagesThatCameBack).toEqual(idsReturned)
        })
      }
    )
  })
})
