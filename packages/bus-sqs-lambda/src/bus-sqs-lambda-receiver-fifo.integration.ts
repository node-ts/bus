import { SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteMessageBatchCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  Message as SqsMessage
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusConfiguration,
  defaultRecoverability,
  handlerFor,
  InMemoryPersistence,
  Logger
} from '@node-ts/bus-core'
import { Command } from '@node-ts/bus-messages'
import { SqsTransport } from '@node-ts/bus-sqs'
import type { SQSBatchResponse } from 'aws-lambda'
import { setTimeout } from 'node:timers/promises'
import { Mock } from 'typemoq'
import { BusSqsLambdaReceiver } from './bus-sqs-lambda-receiver'
import {
  messageTypes,
  TestCommand,
  TestCommandOutcome,
  toLambdaRecord,
  UnhandledCommand
} from './test'

jest.setTimeout(60000)

// Overridable so CI and contributors can point at LocalStack on a different host/port
const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const AWS_REGION = process.env.AWS_REGION!
const AWS_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID!

const MAX_ATTEMPTS = 4
const VISIBILITY_TIMEOUT_SECONDS = 1

const sqs = new SQSClient({ endpoint: LOCALSTACK_ENDPOINT, region: AWS_REGION })
const sns = new SNSClient({ endpoint: LOCALSTACK_ENDPOINT, region: AWS_REGION })

const queueArn = (queueName: string) =>
  `arn:aws:sqs:${AWS_REGION}:${AWS_ACCOUNT_ID}:${queueName}`

const createFifoQueue = async (
  queueName: string,
  attributes: Record<string, string> = {}
): Promise<string> => {
  const { QueueUrl } = await sqs.send(
    new CreateQueueCommand({
      QueueName: queueName,
      Attributes: { FifoQueue: 'true', ...attributes }
    })
  )
  return QueueUrl!
}

/**
 * Reads one batch, or nothing if the queue is empty. SQS delivers nothing from a message group while any of its
 * messages is in flight, but LocalStack does, so this waits until none is.
 */
const readBatch = async (queueUrl: string): Promise<SqsMessage[]> => {
  let numInFlight: string | undefined
  while (numInFlight !== '0') {
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: queueUrl,
        AttributeNames: ['ApproximateNumberOfMessagesNotVisible']
      })
    )
    numInFlight = Attributes?.ApproximateNumberOfMessagesNotVisible
    if (numInFlight !== '0') {
      await setTimeout(100)
    }
  }
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 1,
      MessageSystemAttributeNames: ['All'],
      MessageAttributeNames: ['All']
    })
  )
  return Messages
}

const idOf = ({ Body }: SqsMessage): string =>
  JSON.parse(JSON.parse(Body!).Message).id

/**
 * Sends h1, u1, h2 and h3 to one message group, where u1 has no handler, and invokes a simulated Lambda with what's on
 * the queue until it's empty
 * @returns how many times each message was handled, and the ids of the messages that were dead-lettered
 */
const runGroup = async (
  name: string,
  maxReceiveCount: number,
  reportBatchItemFailures: boolean,
  configure: (configuration: BusConfiguration) => BusConfiguration
) => {
  const queueName = `integration-bus-sqs-lambda-${name}.fifo`
  const deadLetterQueueName = `integration-bus-sqs-lambda-${name}-dead-letter.fifo`
  const deadLetterQueueUrl = await createFifoQueue(deadLetterQueueName)
  const queueUrl = await createFifoQueue(queueName, {
    VisibilityTimeout: `${VISIBILITY_TIMEOUT_SECONDS}`,
    RedrivePolicy: JSON.stringify({
      deadLetterTargetArn: queueArn(deadLetterQueueName),
      maxReceiveCount
    })
  })

  const timesHandled: Record<string, number> = {}
  const bus = configure(
    Bus.configure()
      .withMessageTypes(messageTypes)
      .withTransport(
        new SqsTransport(
          {
            queueArn: queueArn(queueName),
            deadLetterQueueArn: queueArn(deadLetterQueueName)
          },
          sqs,
          sns
        )
      )
      // The messages are sent straight to the queue, so it has no subscriptions
      .withResourceVerification(false)
      .withReceiver(new BusSqsLambdaReceiver({ reportBatchItemFailures }))
      .withRecoverability(
        defaultRecoverability({ maxAttempts: MAX_ATTEMPTS, delay: 0 })
      )
      .withLogger(() => Mock.ofType<Logger>().object)
      .withHandler(
        handlerFor(TestCommand, async ({ id }) => {
          timesHandled[id] = (timesHandled[id] ?? 0) + 1
        })
      )
  ).build()
  await bus.initialize()

  const messages: (Command & { id: string })[] = [
    new TestCommand('h1', TestCommandOutcome.Succeed),
    new UnhandledCommand('u1'),
    new TestCommand('h2', TestCommandOutcome.Succeed),
    new TestCommand('h3', TestCommandOutcome.Succeed)
  ]
  for (const message of messages) {
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: queueUrl,
        MessageGroupId: 'group',
        MessageDeduplicationId: message.id,
        MessageBody: JSON.stringify({
          Message: JSON.stringify(message),
          MessageAttributes: {
            messageId: { Type: 'String', Value: message.id }
          }
        })
      })
    )
  }

  let batch = await readBatch(queueUrl)
  while (batch.length) {
    const [outcome] = await Promise.allSettled([
      bus.receive<SQSBatchResponse | undefined>({
        Records: batch.map(message =>
          toLambdaRecord(message, queueArn(queueName))
        )
      })
    ])
    // Lambda deletes nothing when the invocation fails, and otherwise every record that isn't reported as failed
    if (outcome.status === 'fulfilled') {
      const failedIds = (outcome.value?.batchItemFailures ?? []).map(
        failure => failure.itemIdentifier
      )
      const succeeded = batch.filter(
        ({ MessageId }) => !failedIds.includes(MessageId!)
      )
      if (succeeded.length) {
        await sqs.send(
          new DeleteMessageBatchCommand({
            QueueUrl: queueUrl,
            Entries: succeeded.map(({ MessageId, ReceiptHandle }) => ({
              Id: MessageId,
              ReceiptHandle
            }))
          })
        )
      }
    }
    batch = await readBatch(queueUrl)
  }

  const deadLetteredIds = (await readBatch(deadLetterQueueUrl)).map(idOf).sort()
  await bus.dispose()
  for (const QueueUrl of [queueUrl, deadLetterQueueUrl]) {
    await sqs.send(new DeleteQueueCommand({ QueueUrl }))
  }
  return { timesHandled, deadLetteredIds }
}

describe('BusSqsLambdaReceiver', () => {
  describe('when a FIFO batch has a record with no handler before ones that are handled', () => {
    const cases: {
      mode: string
      name: string
      maxReceiveCount?: number
      reportBatchItemFailures?: boolean
      configure?: (configuration: BusConfiguration) => BusConfiguration
      timesHandled: Record<string, number>
      deadLetteredIds: string[]
    }[] = [
      {
        mode: 'without reportBatchItemFailures enabled',
        name: 'fifo-default',
        timesHandled: { h1: 1, h2: MAX_ATTEMPTS, h3: MAX_ATTEMPTS },
        deadLetteredIds: ['u1']
      },
      {
        mode: "with a maxReceiveCount below the policy's attempts",
        name: 'fifo-redrive',
        maxReceiveCount: 2,
        timesHandled: { h1: 1, h2: 2, h3: 2 },
        deadLetteredIds: ['h2', 'h3', 'u1']
      },
      {
        mode: 'with reportBatchItemFailures enabled',
        name: 'fifo-partial',
        reportBatchItemFailures: true,
        timesHandled: { h1: 1, h2: 1, h3: 1 },
        deadLetteredIds: ['u1']
      },
      {
        mode: 'with withOutbox()',
        name: 'fifo-outbox',
        configure: configuration =>
          configuration.withPersistence(new InMemoryPersistence()).withOutbox(),
        timesHandled: { h1: 1, h2: 1, h3: 1 },
        deadLetteredIds: ['u1']
      },
      {
        mode: 'with withOutbox() and a maxReceiveCount below the attempts',
        name: 'fifo-outbox-redrive',
        maxReceiveCount: 2,
        configure: configuration =>
          configuration.withPersistence(new InMemoryPersistence()).withOutbox(),
        timesHandled: { h1: 1, h2: 1, h3: 1 },
        deadLetteredIds: ['h2', 'h3', 'u1']
      },
      {
        mode: 'with it discarded by name',
        name: 'fifo-discard',
        configure: configuration =>
          configuration.withUnhandledMessages({
            discard: ({ $name }) => $name === UnhandledCommand.NAME
          }),
        timesHandled: { h1: 1, h2: 1, h3: 1 },
        deadLetteredIds: []
      }
    ]

    describe.each(cases)(
      '$mode',
      ({
        name,
        maxReceiveCount = 15,
        reportBatchItemFailures = false,
        configure = configuration => configuration,
        timesHandled,
        deadLetteredIds
      }) => {
        let result: Awaited<ReturnType<typeof runGroup>>

        beforeAll(async () => {
          result = await runGroup(
            name,
            maxReceiveCount,
            reportBatchItemFailures,
            configure
          )
        })

        it(`should handle the records ${JSON.stringify(timesHandled)} times`, () => {
          expect(result.timesHandled).toEqual(timesHandled)
        })

        it(`should dead-letter ${deadLetteredIds.join(', ') || 'nothing'}`, () => {
          expect(result.deadLetteredIds).toEqual(deadLetteredIds)
        })
      }
    )
  })
})
