import { Command, Message, MessageAttributes } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { Mock } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import {
  InvalidParkingLimit,
  OutgoingMessage,
  ParkedMessagesOptionsInvalid,
  ParkedOutgoingMessage,
  ParkingNotSupported
} from '../outgoing-message'
import { ResourcesNotProvisioned } from '../provisioning'
import {
  createStoredMessage,
  LifecycleQueue,
  RecordingLogger,
  ShortLeasePersistence,
  TestCommand,
  TestCommand2,
  TestEvent,
  testMessageTypes
} from '../test'
import { InMemoryQueue, MessageNotSendable } from '../transport'
import { sleep } from '../util'
import {
  InMemoryPersistence,
  Persistence,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions
} from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { InvalidOperation } from './error'

jest.setTimeout(40_000)

const LIMIT = 2
const GONE = 'queue-that-is-gone'

/**
 * An in-memory queue that records every try to send a message, refuses `TestCommand2`, and can fail them all as a
 * broker that's down would. Like any in-memory queue, it only finds its own address.
 */
class FailingQueue extends InMemoryQueue {
  readonly tries: string[] = []
  readonly sent: string[] = []
  outage: Error | undefined

  constructor() {
    super({ receiveTimeoutMs: 50 })
  }

  override async send<TCommand extends Command>(
    command: TCommand,
    attributes?: MessageAttributes
  ): Promise<void> {
    this.attempt(attributes)
    if (command.$name === TestCommand2.NAME) {
      throw new MessageNotSendable(command.$name, 'FailingQueue', 'too large')
    }
    await super.send(command, attributes)
    this.sent.push(attributes!.messageId!)
  }

  override async sendToAddress(
    address: string,
    message: Message,
    attributes?: MessageAttributes
  ): Promise<void> {
    this.attempt(attributes)
    await super.sendToAddress(address, message, attributes)
    this.sent.push(attributes!.messageId!)
  }

  triesOf(id: string): number {
    return this.tries.filter(tried => tried === id).length
  }

  private attempt(attributes?: MessageAttributes): void {
    this.tries.push(attributes!.messageId!)
    if (this.outage) {
      throw this.outage
    }
  }
}

/**
 * A persistence that sends stored messages, as one written for 2.0, which can't park them
 */
class PersistenceOf20 extends ShortLeasePersistence {
  override recordRefusedOutgoingMessages = undefined as never
  override listParkedOutgoingMessages = undefined as never
  override replayParkedOutgoingMessages = undefined as never
  override removeParkedOutgoingMessages = undefined as never
}

const until = async (condition: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 30_000
  while (!(await condition())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for the condition')
    }
    await sleep(20)
  }
}

const parkedIds = async (persistence: InMemoryPersistence): Promise<string[]> =>
  (await persistence.listParkedOutgoingMessages({ limit: 1_000 })).map(
    ({ id }) => id
  )

describe('BusInstance parking', () => {
  const buses: BusInstance[] = []

  const configure = (
    persistence: Persistence,
    queue = new FailingQueue(),
    logger = new RecordingLogger()
  ): BusConfiguration =>
    Bus.configure()
      .withLogger(logger.factory)
      .withMessageTypes(testMessageTypes)
      .withTransport(queue)
      .withPersistence(persistence)
      .withHandler(handlerFor(TestCommand, () => undefined))

  const start = async (configuration: BusConfiguration) => {
    const bus = configuration.build()
    buses.push(bus)
    await bus.initialize()
    if (bus.canStart) {
      await bus.start()
    }
    return bus
  }

  // After each block, since a message that keeps being refused is tried many times a second
  const disposeBuses = async () => {
    await Promise.all(buses.splice(0).map(async bus => bus.dispose()))
  }

  const createReply = (id: string, destination: string): OutgoingMessage =>
    createStoredMessage(id, new TestEvent(), { kind: 'reply', destination })

  describe('when stored messages fail for a reason that is not about them', () => {
    const outages: [string, Error][] = [
      ['the broker is down', new Error('connect ECONNREFUSED 127.0.0.1:5672')],
      [
        'their topic is missing',
        new ResourcesNotProvisioned('FailingQueue', ['Topic test-command'])
      ],
      ['access to them is denied', new Error('AccessDenied')]
    ]
    const results = new Map<
      string,
      { parkedMeanwhile: string[]; sent: string[]; refusals: number[] }
    >()

    const goThrough = async (name: string, outage: Error): Promise<void> => {
      const persistence = new ShortLeasePersistence()
      const queue = new FailingQueue()
      queue.outage = outage
      await start(
        configure(persistence, queue).withDelayedDelivery({
          parkAfterRefusals: LIMIT
        })
      )
      await persistence.storeOutgoingMessages([
        createStoredMessage('send', new TestCommand()),
        createStoredMessage('refused-send', new TestCommand2()),
        createReply('reply', queue.endpointName),
        createReply('refused-reply', GONE)
      ])
      const ids = ['send', 'refused-send', 'reply', 'refused-reply']
      await until(() => ids.every(id => queue.triesOf(id) > LIMIT))
      const parkedMeanwhile = await parkedIds(persistence)
      queue.outage = undefined
      await until(
        async () =>
          queue.sent.length === 2 && (await parkedIds(persistence)).length === 2
      )
      const parked = await persistence.listParkedOutgoingMessages({ limit: 10 })
      results.set(name, {
        parkedMeanwhile,
        sent: [...queue.sent].sort(),
        refusals: parked.map(({ refusals }) => refusals)
      })
    }

    beforeAll(async () => {
      await Promise.all(
        outages.map(async ([name, outage]) => goThrough(name, outage))
      )
    })

    afterAll(disposeBuses)

    it.each(outages)('should park none of them while %s', name => {
      expect(results.get(name)!.parkedMeanwhile).toEqual([])
    })

    it.each(outages)('should send them after %s', name => {
      expect(results.get(name)!.sent).toEqual(['reply', 'send'])
    })

    it.each(outages)(
      'should then park those the transport refuses, without counting the failures while %s',
      name => {
        expect(results.get(name)!.refusals).toEqual([LIMIT, LIMIT])
      }
    )
  })

  describe('when the transport refuses some of the messages that are stored', () => {
    const persistence = new ShortLeasePersistence()
    const queue = new FailingQueue()
    const logger = new RecordingLogger()
    const secret = 'a-secret-value'
    let triesOnceParked: number
    let triesLater: number

    beforeAll(async () => {
      await start(
        configure(persistence, queue, logger).withDelayedDelivery({
          parkAfterRefusals: LIMIT
        })
      )
      const attributes = {
        messageId: 'too-large',
        attributes: { secret },
        stickyAttributes: { secret }
      }
      await persistence.storeOutgoingMessages([
        createStoredMessage('too-large', new TestCommand2(), { attributes }),
        createReply('undeliverable', `${GONE}/${secret}`)
      ])
      const refusedTries = () =>
        queue.triesOf('too-large') + queue.triesOf('undeliverable')
      for (let i = 0; i < 3; i++) {
        await persistence.storeOutgoingMessages([
          createStoredMessage(`good-${i}`, new TestCommand()),
          createReply(`good-reply-${i}`, queue.endpointName)
        ])
        await until(() => queue.sent.length === 2 * (i + 1))
      }
      await until(async () => (await parkedIds(persistence)).length === 2)
      triesOnceParked = refusedTries()
      await sleep(2_500)
      triesLater = refusedTries()
    })

    afterAll(disposeBuses)

    it('should send the others', () => {
      expect(queue.sent).toHaveLength(6)
    })

    it('should park them after the limit, and not try them again', () => {
      expect(triesOnceParked).toEqual(2 * LIMIT)
      expect(triesLater).toEqual(triesOnceParked)
    })

    it('should log each kind as an error, with what to run', () => {
      const logs = logger.holding('Parked stored messages')
      expect(logs).toHaveLength(2)
      logs.forEach(log => expect(log).toMatch(/^error .*bus failed list/))
      expect(logs.join()).toContain("messageId: 'too-large'")
      expect(logs.join()).toContain("messageId: 'undeliverable'")
      expect(logs.join()).toContain('too large')
    })

    it('should never log an attribute or address', () => {
      expect(logger.holding(secret)).toEqual([])
      expect(logger.holding(GONE)).toEqual([])
    })
  })

  describe('when a reply is refused as its outbox is committed', () => {
    const persistence = new ShortLeasePersistence()
    const queue = new FailingQueue()
    let replyId: string
    let refusals: number

    beforeAll(async () => {
      const bus = await start(
        configure(persistence, queue)
          .withOutbox()
          .withHandler(
            handlerFor(TestEvent, async (_event, _attributes, ctx) => {
              replyId = randomUUID()
              await ctx.reply(new TestCommand(), { messageId: replyId })
            })
          )
          .withDelayedDelivery({ parkAfterRefusals: LIMIT })
      )
      await bus.publish(new TestEvent(), { replyTo: GONE })
      await until(async () => (await parkedIds(persistence)).length === 1)
      ;[{ refusals }] = await persistence.listParkedOutgoingMessages({
        limit: 1
      })
    })

    afterAll(disposeBuses)

    it('should only count the tries of the dispatcher', () => {
      expect(refusals).toEqual(LIMIT)
      expect(queue.triesOf(replyId)).toEqual(LIMIT + 1)
    })
  })

  describe('when many messages are replayed that still fail', () => {
    const persistence = new ShortLeasePersistence()
    const queue = new FailingQueue()
    const logger = new RecordingLogger()
    const failing = Array.from({ length: 200 }, (_, i) => `failing-${i}`)

    beforeAll(async () => {
      await persistence.storeOutgoingMessages(
        failing.map(id => createStoredMessage(id, new TestCommand2()))
      )
      const claimed = await persistence.claimDueOutgoingMessages({
        replies: false,
        limit: failing.length,
        leaseMs: 1,
        maxLeaseMs: 1
      })
      const error = { name: 'MessageNotSendable', message: 'Too large' }
      await persistence.recordRefusedOutgoingMessages(
        claimed.map(({ id, attempts }) => ({ id, attempts: attempts!, error })),
        1
      )
      // In a way that says nothing about whether the message is at fault, so it could pause sending
      queue.send = async (command, attributes) => {
        if (command.$name === TestCommand2.NAME) {
          queue.tries.push(attributes!.messageId!)
          throw new Error('Something else')
        }
        queue.sent.push(attributes!.messageId!)
      }
      await persistence.replayParkedOutgoingMessages(failing)
      await start(
        configure(persistence, queue, logger).withDelayedDelivery({
          parkAfterRefusals: LIMIT
        })
      )
      await until(() => failing.every(id => queue.triesOf(id) > 0))
      await persistence.storeOutgoingMessages(
        Array.from({ length: 20 }, (_, i) =>
          createStoredMessage(`good-${i}`, new TestCommand())
        )
      )
      await until(() => queue.sent.length === 20)
    })

    afterAll(disposeBuses)

    it('should send the others without pausing', () => {
      expect(queue.sent).toHaveLength(20)
      expect(logger.holding('Paused sending')).toEqual([])
    })
  })

  describe('when an operator lists, replays and removes parked messages', () => {
    const persistence = new ShortLeasePersistence()
    const queue = new LifecycleQueue()
    const ids = ['reply-1', 'reply-2', 'reply-3']
    let sut: BusInstance
    let listed: ParkedOutgoingMessage[]
    let filtered: ParkedOutgoingMessage[]
    let replayed: string[]
    let removed: string[]
    let left: ParkedOutgoingMessage[]
    let errors: unknown[]

    beforeAll(async () => {
      await persistence.storeOutgoingMessages(
        ids.map(id => createReply(id, GONE))
      )
      await persistence.claimDueOutgoingMessages({
        replies: true,
        limit: ids.length,
        leaseMs: 1,
        maxLeaseMs: 1
      })
      const error = { name: 'EndpointNotFound', message: 'No queue' }
      await persistence.recordRefusedOutgoingMessages(
        ids.map(id => ({ id, attempts: 1, error })),
        1
      )

      // Never initialized, as `bus failed` uses it, and not configured to park messages itself
      sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withPersistence(persistence)
        .withTransport(queue)
        .build()
      listed = await sut.listParkedMessages()
      filtered = await sut.listParkedMessages({
        messageName: TestEvent.NAME,
        after: 'reply-1',
        limit: 1
      })
      replayed = await sut.replayParkedMessages({ ids: ['reply-1', 'other'] })
      removed = await sut.removeParkedMessages({ ids: ['reply-1', 'reply-2'] })
      left = await sut.listParkedMessages()
      const rejection = async (call: Promise<unknown>) =>
        call.catch((e: unknown) => e)
      errors = [
        await rejection(sut.listParkedMessages({ limit: 0 })),
        await rejection(
          sut.replayParkedMessages({ ids: Array.from({ length: 101 }, String) })
        )
      ]
      await sut.dispose()
      errors.push(await rejection(sut.listParkedMessages()))
    })

    it('should list what is parked', () => {
      expect(listed.map(({ id }) => id)).toEqual(ids)
      expect(filtered.map(({ id }) => id)).toEqual(['reply-2'])
    })

    it('should return the ids of those that were replayed or removed', () => {
      expect(replayed).toEqual(['reply-1'])
      expect(removed).toEqual(['reply-2'])
      expect(left.map(({ id }) => id)).toEqual(['reply-3'])
    })

    it('should never connect the transport', () => {
      expect(queue.steps).toEqual(['dispose'])
    })

    it('should reject options it can not use, and once the bus is disposed', () => {
      expect(errors).toEqual([
        expect.any(ParkedMessagesOptionsInvalid),
        expect.any(ParkedMessagesOptionsInvalid),
        expect.any(InvalidOperation)
      ])
    })
  })

  describe('when parking is not configured', () => {
    const persistence = new ShortLeasePersistence()
    const queue = new FailingQueue()
    const logger = new RecordingLogger()
    let refused: string[]

    beforeAll(async () => {
      persistence.recordRefusedOutgoingMessages = async refusals => {
        refused.push(...refusals.map(({ id }) => id))
        return []
      }
      refused = []
      await start(configure(persistence, queue, logger))
      await persistence.storeOutgoingMessages([createReply('refused', GONE)])
      await until(() => queue.triesOf('refused') > 5)
    })

    afterAll(disposeBuses)

    it('should count and warn about nothing', () => {
      expect(refused).toEqual([])
      expect(logger.holding('parkAfterRefusals')).toEqual([])
    })
  })

  describe('when the persistence can not park messages', () => {
    const queue = new FailingQueue()
    const logger = new RecordingLogger()
    let errors: unknown[]

    beforeAll(async () => {
      const persistence = new PersistenceOf20()
      const bus = await start(
        configure(persistence, queue, logger).withDelayedDelivery({
          parkAfterRefusals: 1
        })
      )
      await persistence.storeOutgoingMessages([createReply('refused', GONE)])
      await until(() => queue.triesOf('refused') > 5)
      errors = await Promise.all(
        [
          bus.listParkedMessages(),
          bus.replayParkedMessages({ ids: ['refused'] }),
          bus.removeParkedMessages({ ids: ['refused'] })
        ].map(async (call: Promise<unknown>) => call.catch((e: unknown) => e))
      )
    })

    afterAll(disposeBuses)

    it('should say so when an operator asks for them', () => {
      expect(errors).toEqual(
        Array.from({ length: 3 }, () => expect.any(ParkingNotSupported))
      )
    })

    it('should warn once, and keep trying', () => {
      const logs = logger.holding('parkAfterRefusals')
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatch(/^warn .*PersistenceOf20 can't park messages/)
    })
  })

  describe.each<[string, (bus: BusConfiguration) => BusConfiguration]>([
    ['is send-only', bus => bus.asSendOnly()],
    [
      'has dispatching turned off, in a later call',
      bus => bus.withDelayedDelivery({ dispatch: false })
    ],
    [
      'has a receiver',
      bus => bus.withReceiver({ receive: async () => [] } as never)
    ]
  ])('when parking is configured on a bus that %s', (_name, change) => {
    const logger = new RecordingLogger()

    beforeAll(async () => {
      const configuration = Bus.configure()
        .withLogger(logger.factory)
        .withPersistence(new InMemoryPersistence())
        .withDelayedDelivery({ parkAfterRefusals: 300 })
      const bus = change(configuration).build()
      buses.push(bus)
      await bus.initialize()
    })

    afterAll(disposeBuses)

    it('should warn once that it does nothing', () => {
      const logs = logger.holding('parkAfterRefusals')
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatch(/^warn .*doesn't send stored messages/)
    })
  })

  describe('when a bus provisions and initializes its persistence', () => {
    const received: (boolean | undefined)[] = []

    class OptionsPersistence extends InMemoryPersistence {
      async provision(options: PersistenceProvisionOptions) {
        received.push(options.parking)
        return { adapter: 'OptionsPersistence', resources: [] }
      }

      override async initialize(options: PersistenceInitializationOptions) {
        received.push(options.parking)
        await super.initialize(options)
      }
    }

    beforeAll(async () => {
      const silent = () => Mock.ofType<Logger>().object
      for (const parkAfterRefusals of [undefined, 300]) {
        const bus = Bus.configure()
          .withLogger(silent)
          .withPersistence(new OptionsPersistence())
          .withDelayedDelivery({ parkAfterRefusals })
          .build()
        buses.push(bus)
        await bus.provision()
        await bus.initialize()
      }
    })

    afterAll(disposeBuses)

    it('should tell it whether messages are parked', () => {
      expect(received).toEqual([false, false, true, true])
    })
  })

  describe('when the limit is not a whole number of 1 or more', () => {
    it.each([0, -1, 1.5, NaN, Infinity, '300' as never])(
      'should throw for %s',
      parkAfterRefusals => {
        expect(() =>
          Bus.configure().withDelayedDelivery({ parkAfterRefusals })
        ).toThrow(InvalidParkingLimit)
      }
    )
  })
})
