import { SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  ReceiveMessageCommandInput,
  ReceiveMessageCommandOutput,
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
  sleep,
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
      expect(shipping.others).toEqual([{ endpoint: service, count: 1 }])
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
      const { deadLetters } = sut
      const replay = deadLetters.replay.bind(deadLetters)
      deadLetters.replay = async deadLetter => {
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

  describe('when SQS does something else meanwhile', () => {
    const service = `bus-sqs-meanwhile-${run}`
    const clients: SQSClient[] = []

    /**
     * Makes a bus whose requests are given to a function, which can change what SQS does and answers
     */
    const interceptedOperatorOf = (
      deadLetterQueueName: string,
      intercept: (
        commandName: string,
        send: () => Promise<{ output: ReceiveMessageCommandOutput }>
      ) => Promise<unknown>
    ) => {
      const client = createClient()
      clients.push(client)
      client.middlewareStack.add(
        (next, { commandName }) =>
          async args =>
            intercept(commandName!, async () => next(args) as never) as never,
        { step: 'initialize', priority: 'low' }
      )
      return operatorOf(service, deadLetterQueueName, client)
    }

    /**
     * Makes a dead letter queue with the messages `m-0`, `m-1` and so on
     */
    const addDeadLetters = async (name: string, count: number) => {
      const deadLetterQueueName = `bus-sqs-${name}-${run}`
      await createQueue(deadLetterQueueName)
      for (let i = 0; i < count; i++) {
        await addMessage(deadLetterQueueName, `m-${i}`, service)
      }
      return deadLetterQueueName
    }

    beforeAll(async () => createQueue(service))
    afterAll(() => clients.forEach(client => client.destroy()))

    it('should end while more keep arriving', async () => {
      const deadLetterQueueName = await addDeadLetters('arrivals', 5)
      // So that those that arrive are sent in a later second than the look began
      let isLater = false
      const sut = interceptedOperatorOf(
        deadLetterQueueName,
        async (commandName, send) => {
          if (commandName === 'ReceiveMessageCommand') {
            if (!isLater) {
              isLater = true
              await sleep(1_100)
            }
            await addMessage(deadLetterQueueName, 'new', service)
          }
          return send()
        }
      )
      // The default limit would end the look
      const { deadLetters, incomplete } = await sut.listDeadLetters({
        limit: 1_000_000
      })
      expect(incomplete).toEqual(false)
      expect(
        deadLetters.filter(({ messageId }) => messageId !== 'new')
      ).toHaveLength(5)
    })

    it('should stop before SQS shows the first ones again, and say that there may be more', async () => {
      const deadLetterQueueName = await addDeadLetters('late', 1)
      const { now } = performance
      const sut = interceptedOperatorOf(
        deadLetterQueueName,
        async (commandName, send) => {
          const result = await send()
          if (commandName === 'ReceiveMessageCommand') {
            performance.now = () => now.call(performance) + 2 * FOUR_MINUTES_MS
          }
          return result
        }
      )
      try {
        expect(await sut.listDeadLetters()).toMatchObject({
          deadLetters: [{ messageId: 'm-0' }],
          incomplete: true
        })
      } finally {
        performance.now = now
      }
    })

    it('should not call one that someone else holds gone', async () => {
      const deadLetterQueueName = await addDeadLetters('held', 3)
      const sut = operatorOf(service, deadLetterQueueName)
      const ids = (await sut.listDeadLetters()).deadLetters.map(({ id }) => id)
      const { Messages: [held] = [] } = await sqs.send(
        new ReceiveMessageCommand({ QueueUrl: urlOf(deadLetterQueueName) })
      )
      expect((await sut.listDeadLetters()).incomplete).toEqual(true)
      const { changed, notFound, incomplete } = await sut.removeDeadLetters({
        ids
      })
      expect(changed).toHaveLength(2)
      expect(notFound).toEqual([held.MessageId])
      expect(incomplete).toEqual(true)
    })

    it('should put back what the other polls received when one fails', async () => {
      const deadLetterQueueName = await addDeadLetters('failing', 30)
      let polls = 0
      const refused = new Error('Refused')
      const sut = interceptedOperatorOf(
        deadLetterQueueName,
        async (commandName, send) => {
          if (commandName === 'ReceiveMessageCommand' && ++polls === 2) {
            throw refused
          }
          return send()
        }
      )
      await expect(sut.listDeadLetters()).rejects.toBe(refused)
      expect(await countOf(deadLetterQueueName)).toEqual(30)
    })

    it('should not take the queue of another region with the same name for its own', async () => {
      const deadLetterQueueName = await addDeadLetters('region', 1)
      const source = `arn:aws:sqs:eu-central-1:${AWS_ACCOUNT_ID}:${service}`
      const sut = interceptedOperatorOf(
        deadLetterQueueName,
        async (_commandName, send) => {
          const result = await send()
          result.output.Messages?.forEach(message => {
            message.Attributes = {
              ...message.Attributes,
              DeadLetterQueueSourceArn: source
            }
          })
          return result
        }
      )
      expect(await sut.listDeadLetters()).toMatchObject({
        deadLetters: [],
        others: [{ endpoint: source, count: 1 }]
      })
    })

    it.each([
      ['SendMessageCommand', 'replay', 403, false],
      ['DeleteMessageCommand', 'remove', 403, false],
      ['DeleteMessageCommand', 'remove', 500, true],
      ['DeleteMessageCommand', 'replay', 403, true]
    ] as const)(
      'should tell whether one is in doubt when a %s to %s it fails with %i',
      async (failing, action, httpStatusCode, isInDoubt) => {
        const deadLetterQueueName = await addDeadLetters(
          `${failing.slice(0, 6)}-${action}-${httpStatusCode}`,
          1
        )
        const refused = Object.assign(new Error('Refused'), {
          $metadata: { httpStatusCode }
        })
        const sut = interceptedOperatorOf(
          deadLetterQueueName,
          async (commandName, send) => {
            if (commandName === failing) {
              throw refused
            }
            return send()
          }
        )
        const {
          deadLetters: [{ id }]
        } = await sut.listDeadLetters()
        const error = await (
          action === 'replay'
            ? sut.replayDeadLetters({ ids: [id] })
            : sut.removeDeadLetters({ ids: [id] })
        ).catch((thrown: unknown) => thrown)
        if (isInDoubt) {
          expect(error).toMatchObject({
            constructor: DeadLettersIncomplete,
            inDoubt: id
          })
        } else {
          expect(error).toBe(refused)
        }
        expect(await countOf(deadLetterQueueName)).toEqual(1)
      }
    )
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
