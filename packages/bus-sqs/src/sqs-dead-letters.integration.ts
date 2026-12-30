import { SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  ReceiveMessageCommandInput,
  SendMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  createMessageFailure,
  DeadLettersIncomplete,
  FAILURE_HEADER,
  handlerFor,
  toFailureHeader
} from '@node-ts/bus-core'
import {
  DeadLetterTestEvent,
  deadLetterTests,
  silentLogger
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { SqsDeadLetterHeldTooLong, SqsDeadLetterQueueUnsafe } from './error'
import { SqsTransport } from './sqs-transport'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { AWS_REGION, AWS_ACCOUNT_ID } = process.env
const FOUR_MINUTES_MS = 240_000

jest.setTimeout(60_000)

describe('SqsTransport dead letters', () => {
  const run = randomUUID()
  /**
   * Dead letters are read with long polls, since a short one can miss some on AWS. On LocalStack it doesn't, and the tests
   * make too many to wait a second for each.
   */
  const createClient = () => {
    const client = new SQSClient({ endpoint, region: AWS_REGION })
    client.middlewareStack.add(
      (next, { commandName }) =>
        async args => {
          const input = args.input as ReceiveMessageCommandInput
          return next(
            commandName === 'ReceiveMessageCommand' && input.VisibilityTimeout
              ? { ...args, input: { ...input, WaitTimeSeconds: 0 } }
              : args
          )
        },
      { step: 'initialize' }
    )
    return client
  }
  const sqs = createClient()
  const sns = new SNSClient({ endpoint, region: AWS_REGION })
  const buses: BusInstance[] = []
  const queues = new Set<string>()

  const urlOf = (queueName: string) =>
    `https://sqs.${AWS_REGION}.amazonaws.com/${AWS_ACCOUNT_ID}/${queueName}`
  const arnOf = (queueName: string) =>
    `arn:aws:sqs:${AWS_REGION}:${AWS_ACCOUNT_ID}:${queueName}`

  const createTransport = (
    queueName: string,
    deadLetterQueueName: string,
    client = sqs
  ) => {
    queues.add(queueName).add(deadLetterQueueName)
    return new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName,
        deadLetterQueueName,
        waitTimeSeconds: 1
      },
      client,
      sns
    )
  }

  const operatorOf = (
    queueName: string,
    deadLetterQueueName: string,
    client?: SQSClient
  ): BusInstance => {
    const bus = Bus.configure()
      .withLogger(() => silentLogger)
      .withTransport(createTransport(queueName, deadLetterQueueName, client))
      .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
      .build()
    buses.push(bus)
    return bus
  }

  const createQueue = async (
    queueName: string,
    attributes: Record<string, string> = {}
  ) => {
    queues.add(queueName)
    await sqs.send(
      new CreateQueueCommand({ QueueName: queueName, Attributes: attributes })
    )
  }

  const addMessage = async (
    queueName: string,
    messageId: string,
    failedIn?: string
  ) =>
    sqs.send(
      new SendMessageCommand({
        QueueUrl: urlOf(queueName),
        MessageBody: JSON.stringify({
          Message: JSON.stringify(DeadLetterTestEvent({ value: messageId })),
          MessageAttributes: {
            messageId: { Type: 'String', Value: messageId }
          }
        }),
        MessageAttributes: failedIn
          ? {
              [FAILURE_HEADER]: {
                DataType: 'String',
                StringValue: toFailureHeader(
                  createMessageFailure(new Error('Refused'), {
                    endpoint: failedIn,
                    failedAttempts: 1,
                    messageId
                  })
                )
              }
            }
          : undefined
      })
    )

  const countOf = async (queueName: string) => {
    const { Attributes } = await sqs.send(
      new GetQueueAttributesCommand({
        QueueUrl: urlOf(queueName),
        AttributeNames: ['ApproximateNumberOfMessages']
      })
    )
    return Number(Attributes?.ApproximateNumberOfMessages)
  }

  afterAll(async () => {
    await Promise.all(buses.map(async bus => bus.dispose()))
    for (const queueName of queues) {
      await sqs
        .send(new DeleteQueueCommand({ QueueUrl: urlOf(queueName) }))
        // Some tests never create theirs, or delete it
        .catch(() => undefined)
    }
    sqs.destroy()
    sns.destroy()
  })

  describe('when services share a dead letter queue', () => {
    deadLetterTests(
      queueName => createTransport(queueName, `bus-sqs-shared-${run}`),
      {
        isShared: true,
        deleteQueue: async queueName => {
          await sqs.send(new DeleteQueueCommand({ QueueUrl: urlOf(queueName) }))
        },
        readHeaders: ({ raw }) => ({
          ...raw.MessageAttributes,
          ...Object.fromEntries(
            Object.entries(
              JSON.parse(raw.Body).MessageAttributes as Record<
                string,
                { Value: string }
              >
            ).map(([name, { Value }]) => [name, Value])
          )
        })
        // SQS hides what a killed process held for 5 minutes, which is longer than a test can wait
      }
    )
  })

  describe('when looking at a dead letter could move or hide others', () => {
    it('should refuse a queue with a redrive policy of its own', async () => {
      const deadLetterQueueName = `bus-sqs-redrives-${run}`
      await createQueue(`bus-sqs-next-${run}`)
      await createQueue(deadLetterQueueName, {
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: arnOf(`bus-sqs-next-${run}`),
          maxReceiveCount: 1
        })
      })
      await addMessage(deadLetterQueueName, 'a', 'billing')
      const sut = operatorOf('billing', deadLetterQueueName)
      for (let i = 0; i < 2; i++) {
        await expect(sut.listDeadLetters()).rejects.toMatchObject({
          constructor: SqsDeadLetterQueueUnsafe,
          reason: 'redrive-policy'
        })
      }
      expect(await countOf(deadLetterQueueName)).toEqual(1)
    })

    it('should refuse a FIFO queue', async () => {
      const sut = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          new SqsTransport(
            {
              queueArn: arnOf('billing.fifo'),
              deadLetterQueueArn: arnOf('billing-dead-letter.fifo')
            },
            sqs,
            sns
          )
        )
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
      buses.push(sut)
      await expect(sut.listDeadLetters()).rejects.toMatchObject({
        constructor: SqsDeadLetterQueueUnsafe,
        reason: 'fifo'
      })
    })
  })

  describe('when there is no dead letter queue', () => {
    it('should say so', async () => {
      const name = `bus-sqs-missing-${run}`
      await expect(
        operatorOf('billing', name).listDeadLetters()
      ).rejects.toThrow(`SQS queue ${name}`)
    })
  })

  describe('when SQS moved a message itself, since it was received too often', () => {
    const service = `bus-sqs-source-${run}`
    const deadLetterQueueName = `bus-sqs-moved-${run}`

    beforeAll(async () => {
      await createQueue(deadLetterQueueName)
      await createQueue(service, {
        VisibilityTimeout: '0',
        RedrivePolicy: JSON.stringify({
          deadLetterTargetArn: arnOf(deadLetterQueueName),
          maxReceiveCount: 1
        })
      })
      // It keeps the failure of an earlier time, which a script or another service left on it
      await addMessage(service, 'moved', 'shipping')
      while (!(await countOf(deadLetterQueueName))) {
        await sqs.send(new ReceiveMessageCommand({ QueueUrl: urlOf(service) }))
      }
    })

    it('should be of the queue it was moved from, whatever its failure says', async () => {
      const shipping = await operatorOf(
        'shipping',
        deadLetterQueueName
      ).listDeadLetters()
      expect(shipping.deadLetters).toEqual([])
      expect(shipping.others).toEqual([
        { kind: 'endpoint', endpoint: service, count: 1 }
      ])
      const { deadLetters } = await operatorOf(
        service,
        deadLetterQueueName
      ).listDeadLetters()
      expect(deadLetters).toEqual([
        expect.objectContaining({ messageId: 'moved' })
      ])
    })
  })

  describe('when a dead letter was received too long ago', () => {
    it('should leave it, since it may be repeated otherwise', async () => {
      const service = `bus-sqs-old-${run}`
      const deadLetterQueueName = `bus-sqs-old-dead-letter-${run}`
      await createQueue(service)
      await createQueue(deadLetterQueueName)
      await addMessage(deadLetterQueueName, 'a', service)
      const { now } = performance
      const sut = createTransport(service, deadLetterQueueName)
      const bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(sut)
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
      buses.push(bus)
      const {
        deadLetters: [{ id }]
      } = await bus.listDeadLetters()
      const replay = sut.replayDeadLetter.bind(sut)
      sut.replayDeadLetter = async deadLetter => {
        performance.now = () => now.call(performance) + FOUR_MINUTES_MS
        try {
          return await replay(deadLetter)
        } finally {
          performance.now = now
        }
      }
      await expect(bus.replayDeadLetters({ ids: [id] })).rejects.toThrow(
        SqsDeadLetterHeldTooLong
      )
      expect(await countOf(service)).toEqual(0)
      expect((await bus.listDeadLetters()).deadLetters).toHaveLength(1)
    })
  })

  describe('when the answer to a copy is lost', () => {
    it('should not send it again, and say that it is in doubt', async () => {
      const service = `bus-sqs-lost-${run}`
      const deadLetterQueueName = `bus-sqs-lost-dead-letter-${run}`
      await createQueue(service)
      await createQueue(deadLetterQueueName)
      await addMessage(deadLetterQueueName, 'a', service)
      const client = createClient()
      let sends = 0
      client.middlewareStack.add(
        (next, { commandName }) =>
          async args => {
            const output = await next(args)
            if (commandName === 'SendMessageCommand') {
              sends++
              // As the SDK reports a connection that was cut, which it tries again
              throw Object.assign(new Error('socket hang up'), {
                code: 'ECONNRESET',
                name: 'TimeoutError'
              })
            }
            return output
          },
        { step: 'deserialize', priority: 'low' }
      )
      const sut = operatorOf(service, deadLetterQueueName, client)
      const {
        deadLetters: [{ id }]
      } = await sut.listDeadLetters()
      await expect(sut.replayDeadLetters({ ids: [id] })).rejects.toMatchObject({
        constructor: DeadLettersIncomplete,
        changed: [],
        inDoubt: id
      })
      expect(sends).toEqual(1)
      expect(await countOf(service)).toEqual(1)
      expect((await sut.listDeadLetters()).deadLetters).toHaveLength(1)
      client.destroy()
    })
  })
})
