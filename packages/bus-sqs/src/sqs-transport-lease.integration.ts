import { SNSClient } from '@aws-sdk/client-sns'
import {
  ChangeMessageVisibilityCommandInput,
  DeleteQueueCommand,
  SetQueueAttributesCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusConfiguration,
  BusInstance,
  handlerFor,
  retry,
  sleep
} from '@node-ts/bus-core'
import {
  CrashTestCommand,
  silentLogger,
  transportLeaseTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { createServer } from 'node:http'
import { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { SqsVisibilityTimeoutUnknown } from './error'
import { SqsTransport } from './sqs-transport'
import { SqsTransportConfiguration } from './sqs-transport-configuration'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { AWS_REGION, AWS_ACCOUNT_ID } = process.env

const LEASE_SECONDS = 2
const LEASE_MS = LEASE_SECONDS * 1_000

jest.setTimeout(60_000)

/**
 * Called with the name of each command, and its input, before it's sent. It can wait, or throw.
 */
type OnRequest = (command: string, input: object) => Promise<void> | void

describe('SqsTransport', () => {
  const runId = randomUUID()
  const transports: SqsTransport[] = []
  const sns = new SNSClient({ endpoint, region: AWS_REGION })

  const createSqs = (onRequest?: OnRequest) => {
    const sqs = new SQSClient({ endpoint, region: AWS_REGION })
    sqs.middlewareStack.add(
      (next, context) => async args => {
        await onRequest?.(
          (context as { commandName: string }).commandName,
          args.input
        )
        return next(args)
      },
      { step: 'initialize' }
    )
    return sqs
  }

  const createTransport = (
    queueName: string,
    onRequest?: OnRequest,
    configuration: Partial<SqsTransportConfiguration> = {},
    sqs = createSqs(onRequest)
  ) => {
    const transport = new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName: `${queueName}-${runId}`,
        deadLetterQueueName: `${queueName}-${runId}-dead-letter`,
        // As in the script
        resolveTopicName: () => `${queueName}-${runId}`,
        visibilityTimeout: LEASE_SECONDS,
        waitTimeSeconds: 1,
        ...configuration
      },
      sqs,
      sns
    )
    transports.push(transport)
    return transport
  }

  const createBus = async (
    transport: SqsTransport,
    configure: (configuration: BusConfiguration) => BusConfiguration
  ): Promise<BusInstance> => {
    const bus = configure(
      Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
    ).build()
    await bus.initialize()
    await bus.start()
    return bus
  }

  afterAll(async () => {
    const sqs = createSqs()
    const urls = transports.flatMap(({ queueUrl, deadLetterQueueUrl }) => [
      queueUrl,
      deadLetterQueueUrl
    ])
    for (const QueueUrl of new Set(urls)) {
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  transportLeaseTests(
    queueName => createTransport(queueName),
    LEASE_MS,
    join(__dirname, 'test/crashing-service.mts'),
    {
      // The script reads the queue by the name it's given
      QUEUE_SUFFIX: `-${runId}`,
      ENDPOINT: endpoint
    }
  )

  describe('when a handler fails after its lease has ended', () => {
    const events = new EventEmitter()
    const requests: string[] = []
    let deliveries = 0
    let bus: BusInstance

    beforeAll(async () => {
      bus = await createBus(
        createTransport('lease-ended', command => {
          requests.push(command)
        }),
        configuration =>
          configuration
            .withAutoProvision()
            .withMaxLeaseRenewal(0)
            .withRecoverability(() => retry(0))
            .withHandler(
              handlerFor(CrashTestCommand, async () => {
                if (++deliveries > 1) {
                  events.emit('delivered again')
                  return
                }
                await sleep(1.2 * LEASE_MS)
                throw new Error('too late')
              })
            )
      )
      const again = once(events, 'delivered again')
      await bus.send(CrashTestCommand({ value: 'late' }))
      await again
    })

    afterAll(async () => bus.dispose())

    it('should not return the message, which another receiver may have', () => {
      expect(requests).not.toContain('ChangeMessageVisibilityCommand')
    })
  })

  describe('when a message is returned while it is being renewed', () => {
    const events = new EventEmitter()
    const timeouts: (number | undefined)[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = await createBus(
        createTransport('lease-in-flight', async (command, input) => {
          if (command !== 'ChangeMessageVisibilityCommand') {
            return
          }
          const { VisibilityTimeout: timeout } =
            input as ChangeMessageVisibilityCommandInput
          if (timeout === LEASE_SECONDS) {
            events.emit('renewing')
            // Still on its way when the handler fails
            await sleep(200)
          }
          timeouts.push(timeout)
          if (timeout !== LEASE_SECONDS) {
            events.emit('returned')
          }
        }),
        configuration =>
          configuration
            .withAutoProvision()
            .withRecoverability(() => retry(60_000))
            .withHandler(
              handlerFor(CrashTestCommand, async () => {
                await once(events, 'renewing')
                throw new Error('to return it')
              })
            )
      )
      const returned = once(events, 'returned')
      await bus.send(CrashTestCommand({ value: 'returned' }))
      await returned
    })

    afterAll(async () => bus.dispose())

    it('should wait for the renewal, so that it does not undo the delay', () => {
      expect(timeouts).toEqual([LEASE_SECONDS, 60])
    })
  })

  describe('when renewals get no answer, and the handler ends within its lease', () => {
    let deliveries = 0
    let bus: BusInstance

    beforeAll(async () => {
      const events = new EventEmitter()
      bus = await createBus(
        createTransport('lease-hanging', async command => {
          if (command === 'ChangeMessageVisibilityCommand') {
            await new Promise(() => undefined)
          }
          if (command === 'DeleteMessageCommand') {
            events.emit('deleting')
          }
        }),
        configuration =>
          configuration.withAutoProvision().withHandler(
            handlerFor(CrashTestCommand, async () => {
              deliveries++
              await sleep(0.7 * LEASE_MS)
            })
          )
      )
      const deleting = once(events, 'deleting')
      await bus.send(CrashTestCommand({ value: 'hanging' }))
      await deleting
      // Until it would be delivered again, if it wasn't deleted in time
      await sleep(LEASE_MS)
    })

    afterAll(async () => bus.dispose())

    it('should delete the message without waiting for them', () => {
      expect(deliveries).toEqual(1)
    })
  })

  describe('when the queue has a longer visibility timeout than the configuration', () => {
    const queueSeconds = 3
    const timeouts: (number | undefined)[] = []
    let sut: SqsTransport
    let bus: BusInstance

    beforeAll(async () => {
      const queueName = 'lease-of-queue'
      const provisioning = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          createTransport(queueName, undefined, {
            visibilityTimeout: queueSeconds
          })
        )
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await provisioning.provision()
      await provisioning.dispose()

      const events = new EventEmitter()
      sut = createTransport(
        queueName,
        (command, input) => {
          if (command === 'ChangeMessageVisibilityCommand') {
            timeouts.push(
              (input as ChangeMessageVisibilityCommandInput).VisibilityTimeout
            )
            events.emit('renewing')
          }
        },
        { visibilityTimeout: 1 }
      )
      bus = await createBus(sut, configuration =>
        configuration.withHandler(
          handlerFor(CrashTestCommand, async () => {
            await once(events, 'renewing')
          })
        )
      )
      const renewing = once(events, 'renewing')
      await bus.send(CrashTestCommand({ value: 'long queue' }))
      await renewing
    })

    afterAll(async () => bus.dispose())

    it("should renew by the queue's, so that it does not shorten it", () => {
      expect(sut.leaseMs).toEqual(queueSeconds * 1_000)
      expect(timeouts).toEqual([queueSeconds])
    })
  })

  describe("when the queue's visibility timeout is changed while the bus runs", () => {
    const RAISED_SECONDS = 6
    let requests: [string, number | undefined][]
    let events: EventEmitter
    let sut: SqsTransport
    let bus: BusInstance

    const setVisibilityTimeout = async (seconds: number) =>
      createSqs().send(
        new SetQueueAttributesCommand({
          QueueUrl: sut.queueUrl,
          Attributes: { VisibilityTimeout: String(seconds) }
        })
      )

    /**
     * Starts a bus, and has it read the queue's timeout
     */
    const createChanged = async (
      queueName: string,
      handle: () => Promise<void>,
      configure = (configuration: BusConfiguration) => configuration
    ) => {
      requests = []
      events = new EventEmitter()
      sut = createTransport(queueName, (command, input) => {
        const { VisibilityTimeout: timeout } =
          input as ChangeMessageVisibilityCommandInput
        requests.push([command, timeout])
        events.emit(command)
      })
      bus = await createBus(sut, configuration =>
        configure(
          configuration
            .withAutoProvision()
            .withHandler(handlerFor(CrashTestCommand, handle))
        )
      )
      if (!requests.some(([command]) => command === 'ReceiveMessageCommand')) {
        await once(events, 'ReceiveMessageCommand')
      }
    }

    const changes = () =>
      requests.filter(
        ([command]) => command === 'ChangeMessageVisibilityCommand'
      )

    afterEach(async () => bus.dispose())

    it('should renew for the longer timeout that the message was received with', async () => {
      await createChanged('lease-raised', async () => {
        await once(events, 'ChangeMessageVisibilityCommand')
      })
      await setVisibilityTimeout(RAISED_SECONDS)
      const deleting = once(events, 'DeleteMessageCommand')
      await bus.send(CrashTestCommand({ value: 'raised' }))
      await deleting
      expect(changes()).toEqual([
        ['ChangeMessageVisibilityCommand', RAISED_SECONDS]
      ])
    })

    it('should not shorten the timeout that the message was received with', async () => {
      await createChanged('lease-lowered', async () => {
        await setVisibilityTimeout(1)
        await once(events, 'ChangeMessageVisibilityCommand')
      })
      const deleting = once(events, 'DeleteMessageCommand')
      await bus.send(CrashTestCommand({ value: 'lowered' }))
      await deleting
      expect(changes()).toEqual([
        ['ChangeMessageVisibilityCommand', LEASE_SECONDS]
      ])
    })

    it('should still return a message that fails between the old timeout and the new one', async () => {
      await createChanged(
        'lease-raised-failing',
        async () => {
          await sleep(1.2 * LEASE_MS)
          throw new Error('declined')
        },
        configuration =>
          configuration
            .withMaxLeaseRenewal(0)
            .withRecoverability(() => retry(60_000))
      )
      await setVisibilityTimeout(RAISED_SECONDS)
      const returning = once(events, 'ChangeMessageVisibilityCommand')
      await bus.send(CrashTestCommand({ value: 'raised' }))
      await returning
      expect(changes()).toEqual([['ChangeMessageVisibilityCommand', 60]])
    })
  })

  describe('when the bus is initialized without checking its resources', () => {
    it('should send SQS no request', async () => {
      const requests: string[] = []
      const bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(
          createTransport('lease-unchecked', command => {
            requests.push(command)
          })
        )
        .withResourceVerification(false)
        .withMaxLeaseRenewal(60_000)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await bus.initialize()
      await bus.dispose()
      // It doesn't exist, so there's none to delete
      transports.pop()
      expect(requests).toEqual([])
    })
  })

  describe("when reading the queue's visibility timeout fails once", () => {
    it('should read it again, and renew messages', async () => {
      // Provisioning reads the queue's attributes too, so a bus of its own does that
      const provisioning = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport('lease-unreachable'))
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await provisioning.provision()
      await provisioning.dispose()

      const events = new EventEmitter()
      let numReads = 0
      const bus = await createBus(
        createTransport('lease-unreachable', command => {
          if (command === 'GetQueueAttributesCommand') {
            events.emit('reading')
            if (++numReads === 1) {
              throw new Error('unreachable')
            }
          }
          events.emit(command)
        }),
        configuration =>
          configuration.withHandler(
            handlerFor(CrashTestCommand, async () => {
              await once(events, 'ChangeMessageVisibilityCommand')
            })
          )
      )
      while (numReads < 2) {
        await once(events, 'reading')
      }
      const deleting = once(events, 'DeleteMessageCommand')
      await bus.send(CrashTestCommand({ value: 'unreachable' }))
      await deleting
      await bus.dispose()
      expect(numReads).toBeGreaterThanOrEqual(2)
    })
  })

  describe("when reading the queue's visibility timeout keeps failing", () => {
    const NUM_MESSAGES = 4
    const TIMEOUT_READ_MS = 5_000
    const silent = createServer(() => undefined)
    let warnings: string[]

    beforeAll(async () => {
      await once(silent.listen(0, '127.0.0.1'), 'listening')
    })

    afterAll(() => {
      silent.closeAllConnections()
      silent.close()
    })

    /**
     * Has a bus handle messages one at a time
     * @returns when each was handled, in milliseconds since the bus was started
     */
    const handleMessages = async (
      queueName: string,
      sqs: SQSClient
    ): Promise<number[]> => {
      const provisioning = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport(queueName))
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await provisioning.provision()
      await provisioning.dispose()

      warnings = []
      const events = new EventEmitter()
      const handledAt: number[] = []
      const bus = Bus.configure()
        .withLogger(() => ({
          ...silentLogger,
          warn: message => warnings.push(message)
        }))
        .withTransport(createTransport(queueName, undefined, {}, sqs))
        .withConcurrency(1)
        .withHandler(
          handlerFor(CrashTestCommand, () => {
            handledAt.push(performance.now() - startedAt)
            if (handledAt.length === NUM_MESSAGES) {
              events.emit('handled')
            }
          })
        )
        .build()
      await bus.initialize()
      const handled = once(events, 'handled')
      for (let i = 0; i < NUM_MESSAGES; i++) {
        await bus.send(CrashTestCommand({ value: String(i) }))
      }
      const startedAt = performance.now()
      await bus.start()
      await handled
      await bus.dispose()
      return handledAt
    }

    it('should wait 5 seconds for SQS to answer the first time, and then receive messages without waiting', async () => {
      const sqs = createSqs()
      sqs.middlewareStack.add(
        (next, context) => async args => {
          const { commandName } = context as { commandName: string }
          if (commandName === 'GetQueueAttributesCommand') {
            const { port } = silent.address() as AddressInfo
            Object.assign(args.request as object, { port })
          }
          return next(args)
        },
        { step: 'finalizeRequest' }
      )
      const handledAt = await handleMessages('lease-silent', sqs)
      expect(handledAt[0]).toBeGreaterThanOrEqual(TIMEOUT_READ_MS - 100)
      expect(handledAt.at(-1)).toBeLessThan(2 * TIMEOUT_READ_MS)
    })

    it('should log that once as a warning', async () => {
      let numReads = 0
      await handleMessages(
        'lease-throttled',
        createSqs(command => {
          if (command === 'GetQueueAttributesCommand') {
            numReads++
            throw new Error('throttled')
          }
        })
      )
      expect(numReads).toBeGreaterThan(2)
      expect(
        warnings.filter(warning => warning.includes('visibility timeout'))
      ).toHaveLength(1)
    })
  })

  describe("when it isn't allowed to read the queue's visibility timeout", () => {
    const queueName = 'lease-denied'
    const warnings: string[] = []
    const requests: string[] = []
    let sut: SqsTransport

    const deny: OnRequest = command => {
      requests.push(command)
      if (command === 'GetQueueAttributesCommand') {
        throw Object.assign(new Error('denied'), { name: 'AccessDenied' })
      }
    }

    const createDenied = (): BusConfiguration => {
      sut = createTransport(queueName, deny)
      return Bus.configure()
        .withLogger(() => ({
          ...silentLogger,
          warn: message => warnings.push(message)
        }))
        .withTransport(sut)
    }

    beforeAll(async () => {
      const provisioning = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport(queueName))
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await provisioning.provision()
      await provisioning.dispose()
    })

    it('should start, warn once, and renew nothing', async () => {
      const events = new EventEmitter()
      let signal: AbortSignal | undefined
      const bus = createDenied()
        .withHandler(
          handlerFor(CrashTestCommand, async (_message, _attributes, ctx) => {
            signal = ctx.signal
            await sleep(1.2 * LEASE_MS)
            events.emit('handled')
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      const handled = once(events, 'handled')
      await bus.send(CrashTestCommand({ value: 'denied' }))
      await handled
      await bus.dispose()
      expect(
        warnings.filter(warning => warning.includes('sqs:GetQueueAttributes'))
      ).toHaveLength(1)
      expect(requests).not.toContain('ChangeMessageVisibilityCommand')
      expect(signal!.aborted).toEqual(false)
    })

    it('should not start when withMaxLeaseRenewal() was called', async () => {
      const bus = createDenied()
        .withMaxLeaseRenewal(60_000)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await expect(bus.initialize()).rejects.toBeInstanceOf(
        SqsVisibilityTimeoutUnknown
      )
      await bus.dispose()
    })
  })
})
