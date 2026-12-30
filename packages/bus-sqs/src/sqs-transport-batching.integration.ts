import {
  PublishBatchCommandInput,
  PublishBatchCommandOutput,
  PublishCommandInput,
  SNSClient
} from '@aws-sdk/client-sns'
import {
  DeleteMessageBatchCommandInput,
  DeleteMessageCommandInput,
  DeleteQueueCommand,
  GetQueueAttributesCommand,
  SQSClient,
  Message as SQSMessage
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusConfiguration,
  BusInstance,
  handlerFor,
  MessageNotSendable,
  TransportMessage
} from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import { silentLogger } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer, Server } from 'node:http'
import { AddressInfo } from 'node:net'
import { SqsTransport } from './sqs-transport'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { AWS_REGION, AWS_ACCOUNT_ID } = process.env

jest.setTimeout(30_000)

const TestBatchedEvent = defineEvent('@node-ts/bus-sqs/test-batched-event')<{
  i: number
  text?: string
}>()

const TestBatchingCommand = defineCommand(
  '@node-ts/bus-sqs/test-batching-command'
)<{ size: number }>()

/**
 * Called with each request before it's sent. It can change the request, answer it by returning an output, or throw.
 */
type Intercept = (
  command: string,
  input: object,
  send: () => Promise<object>
) => Promise<object | undefined> | object | undefined

const awsError = (name: string, httpStatusCode: number) =>
  Object.assign(new Error(name), {
    name,
    $fault: 'client',
    $metadata: { httpStatusCode }
  })

const range = (length: number) => Array.from({ length }, (_, i) => i)

describe('SqsTransport', () => {
  const runId = randomUUID()
  const plainSqs = new SQSClient({ endpoint, region: AWS_REGION })
  const queueUrls: (string | undefined)[] = []
  let numTransports = 0
  /**
   * The publishes and deletes of the last transport
   */
  let requests: { command: string; input: object }[]

  const commands = () => requests.map(({ command }) => command)

  const createTransport = (
    intercept?: Intercept,
    configuration: Partial<SqsTransportConfiguration> = {},
    sqs = new SQSClient({ endpoint, region: AWS_REGION })
  ) => {
    const recorded: typeof requests = []
    requests = recorded
    const queueName = `batching-${numTransports++}-${runId}`
    const intercepted = <TClient extends SQSClient | SNSClient>(
      client: TClient
    ): TClient => {
      ;(client as SQSClient).middlewareStack.add(
        (next, context) => async args => {
          const { commandName } = context as { commandName: string }
          const command = commandName.replace('Command', '')
          if (/^(Publish|DeleteMessage)/.test(command)) {
            recorded.push({ command, input: args.input })
          }
          const output = await intercept?.(command, args.input, async () => {
            const result = await next(args)
            return result.output
          })
          return output
            ? { output: output as { $metadata: object }, response: {} }
            : next(args)
        },
        { step: 'initialize' }
      )
      return client
    }
    return new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName,
        deadLetterQueueName: `${queueName}-dead-letter`,
        resolveTopicName: name => `${queueName}-${name.split('/').at(-1)!}`,
        waitTimeSeconds: 1,
        ...configuration
      },
      intercepted(sqs),
      intercepted(new SNSClient({ endpoint, region: AWS_REGION }))
    )
  }

  const createBus = async (
    transport: SqsTransport,
    configure = (configuration: BusConfiguration) => configuration
  ): Promise<BusInstance> => {
    const bus = configure(
      Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withConcurrency(10)
        .withAutoProvision()
    ).build()
    await bus.initialize()
    queueUrls.push(transport.queueUrl, transport.deadLetterQueueUrl)
    return bus
  }

  /**
   * Collects the `i` of each event that's handled
   */
  const createInbox = () => {
    const received: number[] = []
    const events = new EventEmitter()
    return {
      received,
      handler: handlerFor(TestBatchedEvent, ({ i }) => {
        received.push(i)
        events.emit('received')
      }),
      hasReceived: async (count: number) => {
        while (received.length < count) {
          await once(events, 'received')
        }
      }
    }
  }

  const publishAtOnce = async (bus: BusInstance, count: number) =>
    Promise.allSettled(
      range(count).map(async i => bus.publish(TestBatchedEvent({ i })))
    )

  const failuresOf = (outcomes: PromiseSettledResult<void>[]) =>
    outcomes.flatMap((outcome, i) =>
      outcome.status === 'rejected'
        ? [{ i, error: outcome.reason as Error }]
        : []
    )

  afterAll(async () => {
    for (const QueueUrl of queueUrls) {
      await plainSqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  describe('when 100 events are published at once', () => {
    describe.each([
      [
        'outside a handler',
        async (bus: BusInstance) => {
          await publishAtOnce(bus, 100)
        }
      ],
      [
        'in a handler',
        async (bus: BusInstance) => bus.send(TestBatchingCommand({ size: 100 }))
      ]
    ])('%s', (_, publish) => {
      const inbox = createInbox()
      let bus: BusInstance

      beforeAll(async () => {
        bus = await createBus(createTransport(), configuration =>
          configuration.withHandler(
            inbox.handler,
            handlerFor(TestBatchingCommand, async ({ size }, _, ctx) => {
              for (const i of range(size)) {
                await ctx.publish(TestBatchedEvent({ i }))
              }
            })
          )
        )
        await bus.start()
        await publish(bus)
        await inbox.hasReceived(100)
      })

      afterAll(async () => bus.dispose())

      it('should publish them in 10 requests', () => {
        const published = commands().filter(name => name === 'PublishBatch')
        expect(published).toHaveLength(10)
      })

      it('should deliver each of them once', () => {
        expect(inbox.received.sort((a, b) => a - b)).toEqual(range(100))
      })
    })
  })

  describe('when events are published one after another', () => {
    let bus: BusInstance

    beforeAll(async () => {
      bus = await createBus(createTransport(), configuration =>
        configuration.withHandler(createInbox().handler)
      )
      for (const i of range(3)) {
        await bus.publish(TestBatchedEvent({ i }))
      }
    })

    afterAll(async () => bus.dispose())

    it('should publish each by itself', () => {
      expect(commands()).toEqual(Array(3).fill('Publish'))
    })
  })

  describe('when events published at once are too large for one request', () => {
    let bus: BusInstance
    let outcomes: PromiseSettledResult<void>[]

    beforeAll(async () => {
      bus = await createBus(createTransport(), configuration =>
        configuration.withHandler(createInbox().handler)
      )
      outcomes = await Promise.allSettled(
        range(6).map(async i =>
          bus.publish(TestBatchedEvent({ i, text: 'x'.repeat(100_000) }))
        )
      )
    })

    afterAll(async () => bus.dispose())

    it('should publish as many together as fit', () => {
      expect(commands()).toEqual(Array(3).fill('PublishBatch'))
      expect(failuresOf(outcomes)).toEqual([])
    })
  })

  describe('when one of 10 events published at once fails', () => {
    const FAILING = 3

    /**
     * Answers that one entry of a batch failed, without sending that one
     */
    const failOne =
      (code: string, publishAlone?: () => void): Intercept =>
      async (command, input, send) => {
        if (command === 'Publish') {
          publishAlone?.()
        }
        if (command !== 'PublishBatch') {
          return undefined
        }
        const [failed] = (
          input as PublishBatchCommandInput
        ).PublishBatchRequestEntries!.splice(FAILING, 1)
        const output = (await send()) as PublishBatchCommandOutput
        return {
          ...output,
          Failed: [{ Id: failed.Id, Code: code, SenderFault: false }]
        }
      }

    describe('and then works', () => {
      const inbox = createInbox()
      let bus: BusInstance
      let outcomes: PromiseSettledResult<void>[]

      beforeAll(async () => {
        bus = await createBus(
          createTransport(failOne('InternalError')),
          configuration => configuration.withHandler(inbox.handler)
        )
        outcomes = await publishAtOnce(bus, 10)
        await bus.start()
        await inbox.hasReceived(10)
      })

      afterAll(async () => bus.dispose())

      it('should publish only that one again', () => {
        const [batch, alone] = requests
        expect(batch.command).toEqual('PublishBatch')
        expect(
          JSON.parse((alone.input as PublishCommandInput).Message!)
        ).toMatchObject({ i: FAILING })
      })

      it('should deliver each of them once', () => {
        expect(failuresOf(outcomes)).toEqual([])
        expect(inbox.received.sort((a, b) => a - b)).toEqual(range(10))
      })
    })

    describe('and is refused for good', () => {
      let bus: BusInstance
      let outcomes: PromiseSettledResult<void>[]

      beforeAll(async () => {
        bus = await createBus(
          createTransport(
            failOne('InvalidParameter', () => {
              throw awsError('InvalidParameterException', 400)
            })
          ),
          configuration => configuration.withHandler(createInbox().handler)
        )
        outcomes = await publishAtOnce(bus, 10)
      })

      afterAll(async () => bus.dispose())

      it('should reject only that one, with the error it has by itself', () => {
        expect(failuresOf(outcomes)).toEqual([
          { i: FAILING, error: expect.any(MessageNotSendable) as Error }
        ])
      })
    })
  })

  describe('when SNS throttles a batch', () => {
    let bus: BusInstance
    let outcomes: PromiseSettledResult<void>[]

    beforeAll(async () => {
      bus = await createBus(
        createTransport(command => {
          if (command.startsWith('Publish')) {
            throw awsError('ThrottledException', 429)
          }
          return undefined
        }),
        configuration => configuration.withHandler(createInbox().handler)
      )
      outcomes = await publishAtOnce(bus, 10)
    })

    afterAll(async () => bus.dispose())

    it('should reject each of them without making more requests', () => {
      expect(failuresOf(outcomes).map(({ error }) => error.name)).toEqual(
        Array(10).fill('ThrottledException')
      )
      expect(commands()).toEqual(['PublishBatch'])
    })
  })

  describe('when the topic of a batch does not exist', () => {
    let bus: BusInstance
    let errors: Error[]

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport())
        .asSendOnly()
        .build()
      await bus.initialize()
      errors = failuresOf(await publishAtOnce(bus, 3)).map(({ error }) => error)
    })

    afterAll(async () => bus.dispose())

    it('should reject each with an error of its own that says how to fix it', () => {
      expect(new Set(errors).size).toEqual(3)
      errors.forEach(error => {
        expect(error.name).toEqual('NotFoundException')
        expect(error.message).toContain('Then run `bus provision`')
      })
    })
  })

  describe('when the bus is disposed right after events are published', () => {
    let outcomes: PromiseSettledResult<void>[]

    beforeAll(async () => {
      const bus = await createBus(createTransport(), configuration =>
        configuration.withHandler(createInbox().handler)
      )
      const publishing = publishAtOnce(bus, 10)
      await bus.dispose()
      outcomes = await publishing
    })

    it('should still publish them', () => {
      expect(failuresOf(outcomes)).toEqual([])
      expect(commands()).toEqual(['PublishBatch'])
    })
  })

  describe('when messages are handled one at a time', () => {
    const inbox = createInbox()

    beforeAll(async () => {
      const bus = await createBus(createTransport(), configuration =>
        configuration.withConcurrency(1).withHandler(inbox.handler)
      )
      await publishAtOnce(bus, 5)
      await bus.start()
      await inbox.hasReceived(5)
      await bus.dispose()
    })

    it('should delete each by itself', () => {
      expect(commands()).toEqual([
        'PublishBatch',
        ...Array<string>(5).fill('DeleteMessage')
      ])
    })
  })

  describe('when 10 messages are handled at the same moment', () => {
    /**
     * Counts what's on the queue, whether it's hidden or not
     */
    const countMessages = async (transport: SqsTransport) => {
      const { Attributes: attributes } = await plainSqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: transport.queueUrl,
          AttributeNames: [
            'ApproximateNumberOfMessages',
            'ApproximateNumberOfMessagesNotVisible'
          ]
        })
      )
      return Object.values(attributes!).reduce(
        (sum, count) => sum + Number(count),
        0
      )
    }

    /**
     * Has 10 handlers wait for each other, and then stops the bus, which waits for their deletes
     * @returns how many messages are left on the queue
     */
    const handleTogether = async (transport: SqsTransport) => {
      const events = new EventEmitter()
      const allStarted = once(events, 'all started')
      let numStarted = 0
      const bus = await createBus(transport, configuration =>
        configuration.withHandler(
          handlerFor(TestBatchedEvent, async () => {
            if (++numStarted === 10) {
              events.emit('all started')
            }
            await allStarted
          })
        )
      )
      await publishAtOnce(bus, 10)
      requests.length = 0
      await bus.start()
      await allStarted
      await bus.stop()
      const numLeft = await countMessages(transport)
      await bus.dispose()
      return numLeft
    }

    describe('and SQS deletes them', () => {
      let numLeft: number

      beforeAll(async () => {
        numLeft = await handleTogether(createTransport())
      })

      it('should delete them with one request', () => {
        expect(commands()).toEqual(['DeleteMessageBatch'])
        expect(numLeft).toEqual(0)
      })
    })

    describe('and SQS refuses to delete one', () => {
      let refused: string | undefined
      let numLeft: number

      beforeAll(async () => {
        numLeft = await handleTogether(
          createTransport((command, input) => {
            if (command === 'DeleteMessageBatch') {
              const [, entry] = (input as DeleteMessageBatchCommandInput)
                .Entries!
              refused = entry.ReceiptHandle
              entry.ReceiptHandle = 'not-a-receipt'
            }
            return undefined
          })
        )
      })

      it('should delete only that one again', () => {
        expect(commands()).toEqual(['DeleteMessageBatch', 'DeleteMessage'])
        expect(
          (requests[1].input as DeleteMessageCommandInput).ReceiptHandle
        ).toEqual(refused)
        expect(numLeft).toEqual(0)
      })
    })

    describe('and the endpoint has no batches', () => {
      let numLeft: number

      beforeAll(async () => {
        numLeft = await handleTogether(
          createTransport(command => {
            if (command === 'DeleteMessageBatch') {
              throw awsError('InvalidAction', 400)
            }
            return undefined
          })
        )
      })

      it('should delete each by itself', () => {
        expect(commands()).toEqual([
          'DeleteMessageBatch',
          ...Array<string>(10).fill('DeleteMessage')
        ])
        expect(numLeft).toEqual(0)
      })
    })

    describe('and SQS does not answer the request', () => {
      let silentServer: Server
      let numLeft: number
      let healthWhileWaiting: string

      beforeAll(async () => {
        silentServer = createServer(() => {
          healthWhileWaiting = transport.connectionHealth().status
        }).listen(0, '127.0.0.1')
        await once(silentServer, 'listening')
        const { port } = silentServer.address() as AddressInfo
        const sqs = new SQSClient({ endpoint, region: AWS_REGION })
        sqs.middlewareStack.add(
          (next, context) => async args => {
            const { commandName } = context as { commandName: string }
            if (commandName === 'DeleteMessageBatchCommand') {
              Object.assign(args.request as object, {
                hostname: '127.0.0.1',
                port
              })
            }
            return next(args)
          },
          { step: 'finalizeRequest', priority: 'low' }
        )
        const transport = createTransport(undefined, {}, sqs)
        numLeft = await handleTogether(transport)
      })

      afterAll(() => {
        silentServer.closeAllConnections()
        silentServer.close()
      })

      it('should not take the connection for lost', () => {
        expect(healthWhileWaiting).toEqual('up')
      })

      it('should delete each by itself after a while', () => {
        expect(commands()).toEqual([
          'DeleteMessageBatch',
          ...Array<string>(10).fill('DeleteMessage')
        ])
        expect(numLeft).toEqual(0)
      })
    })
  })

  describe('when the queue and topics are FIFO ones', () => {
    beforeAll(async () => {
      const transport = createTransport(
        command => (command.startsWith('GetQueue') ? undefined : {}),
        {
          queueName: 'batching.fifo',
          resolveTopicName: () => 'batching.fifo'
        }
      )
      const bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withResourceVerification(false)
        .withHandler(createInbox().handler)
        .build()
      await bus.initialize()
      await publishAtOnce(bus, 3)
      await Promise.all(
        range(3).map(async i =>
          transport.deleteMessage({
            raw: { ReceiptHandle: String(i) }
          } as TransportMessage<SQSMessage>)
        )
      )
      await bus.dispose()
    })

    it('should publish and delete each message by itself', () => {
      expect(commands()).toEqual([
        ...Array<string>(3).fill('Publish'),
        ...Array<string>(3).fill('DeleteMessage')
      ])
    })
  })
})
