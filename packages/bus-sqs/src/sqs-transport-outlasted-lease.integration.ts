import { SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SendMessageCommandInput,
  SetQueueAttributesCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  deadLetter,
  FAILURE_HEADER,
  HandlerContext,
  handlerFor,
  RecoverabilityPolicy,
  retry,
  sleep
} from '@node-ts/bus-core'
import { CrashTestCommand, silentLogger } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { SqsTransport } from './sqs-transport'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { AWS_REGION, AWS_ACCOUNT_ID } = process.env

const LEASE_SECONDS = 2
const LEASE_MS = LEASE_SECONDS * 1_000
/**
 * How long LocalStack can take to show a message again once its visibility timeout has ended, and some more
 */
const SLACK_MS = 2_000

jest.setTimeout(60_000)

interface Scenario {
  /**
   * Handles each delivery, the first of which is 1
   */
  handle: (delivery: number, ctx: HandlerContext) => Promise<void> | void
  /**
   * Called with the name of each command before it's sent, and again once it's answered. It can wait, or throw.
   */
  onRequest?: (command: string) => Promise<void> | void
  onAnswer?: (command: string) => Promise<void> | void
  recoverability?: RecoverabilityPolicy
  maxLeaseRenewalMs?: number
  leaseSeconds?: number
  /**
   * The names of the queues end with it
   */
  suffix?: '' | '.fifo'
  /**
   * Where the queue's redrive policy moves messages. By default it's the bus' dead letter queue, as `provision()` has it.
   */
  redriveTo?: 'dead letter queue' | 'another queue' | 'nowhere'
  concurrency?: number
}

/**
 * Handles a message without letting go of the event loop, so that nothing renews it
 */
const block = (duration: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, duration)

describe('SqsTransport', () => {
  const sns = new SNSClient({ endpoint, region: AWS_REGION })
  const sqs = new SQSClient({ endpoint, region: AWS_REGION })
  const queueUrls: string[] = []
  let requests: string[]
  let copies: SendMessageCommandInput[]
  let errors: unknown[]
  let deliveries: number
  let failures: EventEmitter
  let bus: BusInstance | undefined

  /**
   * Starts a bus on queues of its own, with one message on it
   */
  const start = async ({
    handle,
    onRequest,
    onAnswer,
    recoverability = () => deadLetter(),
    maxLeaseRenewalMs = 0,
    leaseSeconds = LEASE_SECONDS,
    suffix = '',
    redriveTo = 'dead letter queue',
    concurrency = 2
  }: Scenario): Promise<SqsTransport> => {
    requests = []
    copies = []
    errors = []
    deliveries = 0
    failures = new EventEmitter()
    const queueName = `outlasted-${randomUUID()}`
    const arn = `arn:aws:sqs:${AWS_REGION}:${AWS_ACCOUNT_ID}:${queueName}`
    const redriveArn = {
      'dead letter queue': `${arn}-dead-letter${suffix}`,
      'another queue': `${arn}-other${suffix}`,
      nowhere: undefined
    }[redriveTo]
    for (const name of ['-dead-letter', '-other', '']) {
      const { QueueUrl } = await sqs.send(
        new CreateQueueCommand({
          QueueName: `${queueName}${name}${suffix}`,
          Attributes: {
            VisibilityTimeout: String(leaseSeconds),
            ...(!name && redriveArn
              ? {
                  RedrivePolicy: JSON.stringify({
                    deadLetterTargetArn: redriveArn,
                    maxReceiveCount: 15
                  })
                }
              : {}),
            ...(suffix ? { FifoQueue: 'true' } : {})
          }
        })
      )
      queueUrls.push(QueueUrl!)
    }

    const client = new SQSClient({ endpoint, region: AWS_REGION })
    client.middlewareStack.add(
      (next, context) => async args => {
        const { commandName } = context as { commandName: string }
        requests.push(commandName)
        if (commandName === 'SendMessageCommand') {
          copies.push(args.input as SendMessageCommandInput)
        }
        await onRequest?.(commandName)
        const answer = await next(args)
        await onAnswer?.(commandName)
        return answer
      },
      { step: 'initialize' }
    )
    const transport = new SqsTransport(
      {
        queueArn: `${arn}${suffix}`,
        deadLetterQueueArn: `${arn}-dead-letter${suffix}`,
        waitTimeSeconds: 1
      },
      client,
      sns
    )
    bus = Bus.configure()
      .withLogger(() => ({
        ...silentLogger,
        error: (_message, meta) =>
          errors.push((meta as { error?: unknown } | undefined)?.error)
      }))
      .withTransport(transport)
      // The message is sent straight to the queue, so it has no topic
      .withResourceVerification(false)
      .withConcurrency(concurrency)
      .withMaxLeaseRenewal(maxLeaseRenewalMs)
      .withRecoverability(recoverability)
      .withMiddleware({
        incoming: async (_context, next) => {
          const delivery = deliveries + 1
          try {
            await next()
          } finally {
            // The bus settles it after this
            failures.emit(String(delivery))
          }
        }
      })
      .withHandler(
        handlerFor(CrashTestCommand, async (_message, _attributes, ctx) =>
          handle(++deliveries, ctx)
        )
      )
      .build()
    await bus.initialize()
    await bus.start()
    await sqs.send(
      new SendMessageCommand({
        QueueUrl: transport.queueUrl,
        MessageBody: JSON.stringify({
          Message: JSON.stringify(CrashTestCommand({ value: 'outlasted' })),
          MessageAttributes: {}
        }),
        ...(suffix
          ? { MessageGroupId: 'group', MessageDeduplicationId: '1' }
          : {})
      })
    )
    return transport
  }

  /**
   * Waits until there's a dead letter, and then for as long as another could take
   * @returns the failure of each dead letter
   */
  const readDeadLetters = async ({
    deadLetterQueueUrl
  }: SqsTransport): Promise<(string | undefined)[]> => {
    const read: (string | undefined)[] = []
    let until = Infinity
    while (performance.now() < until) {
      const { Messages = [] } = await sqs.send(
        new ReceiveMessageCommand({
          QueueUrl: deadLetterQueueUrl,
          MaxNumberOfMessages: 10,
          WaitTimeSeconds: 1,
          // So that each is only read once
          VisibilityTimeout: 600,
          MessageAttributeNames: ['All']
        })
      )
      read.push(
        ...Messages.map(
          ({ MessageAttributes }) =>
            MessageAttributes?.[FAILURE_HEADER]?.StringValue
        )
      )
      if (read.length && until === Infinity) {
        until = performance.now() + LEASE_MS + SLACK_MS / 2
      }
    }
    return read
  }

  afterEach(async () => bus?.dispose())

  afterAll(async () => {
    for (const QueueUrl of queueUrls) {
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  describe('when a handler fails within its lease', () => {
    it('should dead-letter the message with no other requests', async () => {
      const transport = await start({
        handle: () => {
          throw new Error('fails')
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      expect(
        requests.filter(request => request !== 'ReceiveMessageCommand')
      ).toEqual([
        'GetQueueAttributesCommand',
        'SendMessageCommand',
        'DeleteMessageCommand'
      ])
    })
  })

  describe.each([
    { queue: 'a standard queue', suffix: '' as const },
    { queue: 'a FIFO queue', suffix: '.fifo' as const }
  ])('when a handler outlasts its lease on $queue', ({ suffix }) => {
    it('should only copy the message for the delivery that is held', async () => {
      const transport = await start({
        suffix,
        handle: async delivery => {
          if (delivery === 1) {
            await sleep(1.8 * LEASE_MS)
          }
          throw new Error('fails')
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      expect(deliveries).toEqual(2)
      // A FIFO dead letter queue drops a second copy, but only for 5 minutes
      expect(copies).toHaveLength(1)
      expect(errors).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('visibility timeout')
        })
      )
    })

    it('should not return the message for a delivery that is over', async () => {
      const returned: number[] = []
      const events = new EventEmitter()
      await start({
        suffix,
        handle: async delivery => {
          if (delivery === 1) {
            await sleep(1.8 * LEASE_MS)
          } else {
            await once(failures, '1')
            await sleep(100)
            events.emit('done')
          }
          throw new Error('fails')
        },
        onRequest: command => {
          if (command === 'ChangeMessageVisibilityCommand') {
            returned.push(deliveries)
          }
        },
        recoverability: () => retry(60_000)
      })
      await once(events, 'done')
      await sleep(SLACK_MS)
      expect(deliveries).toEqual(2)
      expect(returned).toEqual([2])
    })
  })

  describe.each([
    { queue: 'a queue the bus made', redriveTo: 'dead letter queue' },
    {
      queue: 'a queue that moves messages to another dead letter queue',
      redriveTo: 'another queue'
    },
    { queue: 'a queue without a redrive policy', redriveTo: 'nowhere' },
    {
      queue: 'a FIFO queue the bus made',
      redriveTo: 'dead letter queue',
      suffix: '.fifo'
    }
  ] as const)(
    'when every delivery would outlast its lease on $queue',
    ({ queue: _, ...scenario }) => {
      it('should run the handler once, and say why it failed on the dead letter', async () => {
        const transport = await start({
          ...scenario,
          concurrency: 1,
          handle: () => {
            block(1.3 * LEASE_MS)
            throw new Error('takes too long')
          }
        })
        expect(await readDeadLetters(transport)).toEqual([
          expect.stringContaining('takes too long')
        ])
        expect(deliveries).toEqual(1)
        expect(copies).toHaveLength(1)
      })
    }
  )

  describe('when every delivery outlasts its lease and is retried', () => {
    it('should run the handler as often as the policy says', async () => {
      const transport = await start({
        concurrency: 1,
        recoverability: ({ failedAttempts }) =>
          failedAttempts < 3 ? retry(0) : deadLetter(),
        handle: () => {
          block(1.3 * LEASE_MS)
          throw new Error('takes too long')
        }
      })
      expect(await readDeadLetters(transport)).toEqual([
        expect.stringContaining('takes too long')
      ])
      expect(deliveries).toEqual(3)
    })
  })

  describe('when the redrive policy is removed while the bus runs', () => {
    it('should dead-letter the message of a handler that outlasts its lease', async () => {
      const transport = await start({
        concurrency: 1,
        handle: async () => {
          await sqs.send(
            new SetQueueAttributesCommand({
              QueueUrl: queueUrls.at(-1),
              Attributes: { RedrivePolicy: '' }
            })
          )
          block(1.3 * LEASE_MS)
          throw new Error('takes too long')
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      // It isn't received again first
      expect(deliveries).toEqual(1)
    })
  })

  describe("when the bus isn't allowed to read the queue's attributes", () => {
    it('should dead-letter the message at once, as it cannot tell that the lease has ended', async () => {
      const transport = await start({
        concurrency: 1,
        handle: () => {
          block(1.3 * LEASE_MS)
          throw new Error('takes too long')
        },
        onRequest: command => {
          if (command === 'GetQueueAttributesCommand') {
            throw Object.assign(new Error('denied'), { name: 'AccessDenied' })
          }
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      expect(deliveries).toEqual(1)
      expect(copies).toHaveLength(1)
    })
  })

  describe('when a clock that is set forward has a lease seem over', () => {
    it('should dead-letter the message on its next delivery', async () => {
      const now = Date.now.bind(Date)
      let clock: jest.SpyInstance | undefined
      const transport = await start({
        handle: delivery => {
          if (delivery === 1) {
            clock = jest
              .spyOn(Date, 'now')
              .mockImplementation(() => now() + 3_600_000)
          }
          throw new Error('fails')
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      clock?.mockRestore()
      // The clock is right again for a message that's received after it was set
      expect(deliveries).toEqual(1)
      expect(copies).toHaveLength(1)
    })
  })

  describe('when the answers to renewals are lost', () => {
    it('should dead-letter the message once SQS delivers it again', async () => {
      const transport = await start({
        maxLeaseRenewalMs: 60_000,
        handle: async delivery => {
          if (delivery === 1) {
            await sleep(1.2 * LEASE_MS)
          }
          throw new Error('fails')
        },
        onAnswer: async command => {
          if (command === 'ChangeMessageVisibilityCommand') {
            throw new Error('The answer was lost')
          }
        }
      })
      const deadLetters = await readDeadLetters(transport)
      expect(deadLetters).toEqual([expect.any(String)])
      expect(deliveries).toEqual(1)
    })
  })

  describe('when a renewal is answered slowly, but within the lease', () => {
    it('should dead-letter the message at once', async () => {
      const transport = await start({
        maxLeaseRenewalMs: 60_000,
        handle: async () => {
          await sleep(1.4 * LEASE_MS)
          throw new Error('fails')
        },
        onAnswer: async command => {
          if (command === 'ChangeMessageVisibilityCommand') {
            await sleep(LEASE_MS / 5)
          }
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      expect(deliveries).toEqual(1)
    })
  })

  describe('when a renewal gets to SQS after it delivered the message again', () => {
    it('should not take the message for held', async () => {
      // Long enough for LocalStack, which looks once a second, to deliver it again while the renewal is on its way
      const leaseSeconds = 6
      const events = new EventEmitter()
      let numRenewals = 0
      const transport = await start({
        leaseSeconds,
        maxLeaseRenewalMs: 60_000,
        handle: async delivery => {
          if (delivery === 1) {
            // Has the renewal start late
            block(0.9 * leaseSeconds * 1_000)
            await once(events, 'renewed late')
          } else {
            await once(failures, '1')
            await sleep(200)
          }
          throw new Error('fails')
        },
        onRequest: async command => {
          if (
            command === 'ChangeMessageVisibilityCommand' &&
            ++numRenewals === 1
          ) {
            while (deliveries < 2) {
              await sleep(10)
            }
          }
        },
        onAnswer: command => {
          if (command === 'ChangeMessageVisibilityCommand') {
            // Once the transport has it
            setImmediate(() => events.emit('renewed late'))
          }
        }
      })
      expect(await readDeadLetters(transport)).toHaveLength(1)
      expect(copies).toHaveLength(1)
    })
  })
})
