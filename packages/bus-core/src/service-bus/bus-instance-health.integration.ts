import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { handlerFor } from '../handler'
import { BusHealth, ConnectionHealth } from '../health'
import { Logger } from '../logger'
import {
  ClaimOutgoingMessagesOptions,
  OutgoingMessage
} from '../outgoing-message'
import { Receiver } from '../receiver'
import { LifecycleQueue, testMessageTypes } from '../test'
import { TestCommand } from '../test/test-command'
import {
  InMemoryMessage,
  InMemoryQueue,
  Transport,
  TransportMessage
} from '../transport'
import { sleep } from '../util'
import { InMemoryPersistence } from '../workflow'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'
import { BusState } from './bus-state'

jest.setTimeout(60_000)

const connectionError = () =>
  Object.assign(new Error('connect to rabbit.internal:5672 as orders failed'), {
    code: 'ECONNREFUSED'
  })

/**
 * Says of its connection what a test tells it to, and its reads and sends can fail
 */
class ReportingQueue extends InMemoryQueue {
  report: () => ConnectionHealth = () => ({ status: 'up' })
  isBroken = false
  /**
   * Whether its reads wait until it's stopped, as with a transport that waits for a message
   */
  isWaiting = false
  private readonly stopped = Promise.withResolvers<void>()

  constructor() {
    super({ receiveTimeoutMs: 50 })
  }

  async stop(): Promise<void> {
    this.stopped.resolve()
  }

  connectionHealth(): ConnectionHealth {
    return this.report()
  }

  async readNextMessage(): Promise<
    TransportMessage<InMemoryMessage> | undefined
  > {
    this.throwIfBroken()
    if (this.isWaiting) {
      await this.stopped.promise
      return undefined
    }
    return super.readNextMessage()
  }

  async send(
    ...args: Parameters<InMemoryQueue['send']>
  ): ReturnType<InMemoryQueue['send']> {
    this.throwIfBroken()
    return super.send(...args)
  }

  private throwIfBroken(): void {
    if (this.isBroken) {
      throw connectionError()
    }
  }
}

/**
 * Someone's own transport, from before `connectionHealth()`
 */
const withoutConnectionHealth = (queue: ReportingQueue): ReportingQueue =>
  Object.defineProperty(queue, 'connectionHealth', { value: undefined })

/**
 * A store that can't be claimed from while it's broken, or whose claims get no answer while it's frozen
 */
class UnreliablePersistence extends InMemoryPersistence {
  isBroken = false

  async claimDueOutgoingMessages(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]> {
    if (this.isBroken) {
      throw connectionError()
    }
    return super.claimDueOutgoingMessages(options)
  }
}

const receiver: Receiver = { receive: async () => [] }

/**
 * An outage that began a minute ago
 */
const OUTAGE: ConnectionHealth = Object.freeze({
  status: 'down',
  since: new Date(Date.now() - 60_000),
  reason: 'Lost the connection'
})

describe('BusInstance health', () => {
  let sut: BusInstance
  let queue: ReportingQueue
  let events: EventEmitter

  const configure = (transport: Transport<InMemoryMessage>) =>
    Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(testMessageTypes)
      .withTransport(transport)

  const withHeldHandler = (transport: Transport<InMemoryMessage>) =>
    configure(transport)
      .withConcurrency(2)
      .withHandler(
        handlerFor(TestCommand, async () => {
          events.emit('handling')
          await once(events, 'release')
        })
      )

  const start = async (bus: BusInstance) => {
    sut = bus
    await sut.initialize()
    await sut.start()
  }

  /**
   * Asks as often as a probe would, until it gives what's expected
   */
  const until = async (
    isExpected: (health: BusHealth) => boolean
  ): Promise<BusHealth> => {
    while (!isExpected(sut.health())) {
      await sleep(20)
    }
    return sut.health()
  }

  const probes = () => {
    const { live, ready, status, state } = sut.health()
    return { live, ready, status, state }
  }

  beforeEach(() => {
    events = new EventEmitter()
    queue = new ReportingQueue()
  })

  afterEach(async () => {
    events.emit('release')
    await sut.dispose()
  })

  describe('when a bus goes through its lifecycle', () => {
    it('should only be ready while it is started, and always live', async () => {
      const seen: Record<string, ReturnType<typeof probes>> = {}
      sut = withHeldHandler(new LifecycleQueue()).build()
      seen.built = probes()
      const initializing = sut.initialize()
      seen.initializing = probes()
      await initializing
      seen.initialized = probes()
      const starting = sut.start()
      seen.starting = probes()
      await starting
      seen.started = probes()

      const handling = once(events, 'handling')
      await sut.send(new TestCommand())
      await handling
      const stopping = sut.stop()
      seen.stopping = probes()
      events.emit('release')
      await stopping
      seen.stopped = probes()

      await sut.start()
      seen.startedAgain = probes()
      const disposing = sut.dispose()
      seen.disposing = probes()
      await disposing
      seen.disposed = probes()

      const working = { live: true, ready: true, status: 'healthy' }
      const not = { live: true, ready: false, status: 'unhealthy' }
      expect(seen).toEqual({
        built: { ...not, state: BusState.Stopped },
        initializing: { ...not, state: BusState.Stopped },
        initialized: { ...not, state: BusState.Stopped },
        starting: { ...not, state: BusState.Starting },
        started: { ...working, state: BusState.Started },
        stopping: { ...not, state: BusState.Stopping },
        stopped: { ...not, state: BusState.Stopped },
        startedAgain: { ...working, state: BusState.Started },
        disposing: { ...not, state: BusState.Stopping },
        disposed: { ...not, state: BusState.Stopped }
      })
    })

    it.each([
      ['only sends', () => configure(queue).asSendOnly().build()],
      ['has a receiver', () => configure(queue).withReceiver(receiver).build()]
    ])(
      'should be ready from initialize() to dispose() if it %s',
      async (_, build) => {
        sut = build()
        expect(probes().ready).toEqual(false)
        await sut.initialize()
        expect(probes()).toMatchObject({ ready: true, status: 'healthy' })
        expect(sut.health().dispatcher).toBeUndefined()
        await sut.dispose()
        expect(probes().ready).toEqual(false)
      }
    )

    it('should be ready as a scheduler once the store can be claimed from', async () => {
      const store = new UnreliablePersistence()
      store.isBroken = true
      await start(configure(queue).withPersistence(store).asScheduler().build())
      await sleep(200)
      expect(probes()).toMatchObject({ live: true, ready: false })
      store.isBroken = false
      const { status, dispatcher } = await until(({ ready }) => ready)
      expect(status).toEqual('healthy')
      expect(dispatcher?.status).toEqual('up')
    })
  })

  describe('when the transport loses its connection', () => {
    beforeEach(async () => start(configure(queue).build()))

    it('should only be unhealthy, once that has lasted 5 seconds', () => {
      sut.health()
      const since = new Date()
      queue.report = () => ({ ...OUTAGE, since })
      expect(probes()).toMatchObject({ status: 'healthy' })
      queue.report = () => OUTAGE
      expect(probes()).toMatchObject({
        live: true,
        ready: true,
        status: 'unhealthy'
      })
      expect(sut.health().transport).toMatchObject(OUTAGE)
      queue.report = () => ({ status: 'up' })
      expect(probes().status).toEqual('healthy')
    })

    it('should be ready if it first asks during the outage, but received before it', () => {
      queue.report = () => ({ ...OUTAGE, answeredAt: new Date() })
      expect(probes()).toMatchObject({ ready: true, status: 'unhealthy' })
    })

    it('should not be live or ready once the transport gives up', () => {
      sut.health()
      queue.report = () => ({ status: 'failed', reason: 'Gave up' })
      expect(probes()).toMatchObject({
        live: false,
        ready: false,
        status: 'unhealthy'
      })
    })

    it('should be live while it is disposed, whatever the transport says', async () => {
      queue.report = () => ({ status: 'failed' })
      const disposing = sut.dispose()
      expect(probes().live).toEqual(true)
      await disposing
      expect(sut.health()).toMatchObject({
        live: true,
        transport: { status: 'unknown' },
        persistence: { status: 'unknown' }
      })
    })
  })

  describe('when a transport has not received since it was started', () => {
    it('should not be ready until it has', async () => {
      queue.report = () => ({ ...OUTAGE, reason: 'No answer yet' })
      // Its reads end without a message, which would be an answer
      queue.isWaiting = true
      await start(configure(queue).build())
      expect(probes().ready).toEqual(false)
      const lastStart = new Date(Date.now() - 60_000)
      queue.report = () => ({ status: 'up', answeredAt: lastStart })
      expect(probes().ready).toEqual(false)
      queue.report = () => ({ status: 'up', answeredAt: new Date() })
      expect(probes().ready).toEqual(true)
    })
  })

  describe('when a transport does not have connectionHealth()', () => {
    it('should never be ready while its reads fail, and recover by itself', async () => {
      withoutConnectionHealth(queue).isBroken = true
      await start(configure(queue).build())
      const { live, ready, transport } = await until(
        health => health.transport.status === 'down'
      )
      expect({ live, ready }).toEqual({ live: true, ready: false })
      expect(transport).toMatchObject({
        reason: 'Messages could not be read from the queue',
        code: 'ECONNREFUSED'
      })
      expect(Date.now() - +transport.since!).toBeGreaterThanOrEqual(5_000)

      queue.isBroken = false
      await until(health => health.status === 'healthy')
    })

    it('should be ready once a read has waited for 5 seconds without failing', async () => {
      withoutConnectionHealth(queue).isWaiting = true
      await start(configure(queue).build())
      await sleep(1_000)
      expect(probes().ready).toEqual(false)
      const { transport, status } = await until(({ ready }) => ready)
      expect({ transport, status }).toEqual({
        transport: { status: 'unknown' },
        status: 'healthy'
      })
    })
  })

  describe('when an adapter breaks its contract', () => {
    it.each([
      [
        'throws',
        () => {
          throw connectionError()
        }
      ],
      ['returns nothing', () => undefined],
      ['returns another status', () => ({ status: 'fine' })]
    ])('should not know if it %s', async (_, report) => {
      queue.report = report as () => ConnectionHealth
      queue.isWaiting = true
      await start(configure(queue).build())
      expect(sut.health()).toMatchObject({
        live: true,
        transport: { status: 'unknown' }
      })
    })

    it('should only show what it may', async () => {
      queue.report = () =>
        ({
          ...OUTAGE,
          since: 'yesterday',
          code: 'rabbit.internal refused orders',
          host: 'rabbit.internal'
        }) as unknown as ConnectionHealth
      await start(configure(queue).build())
      const health = sut.health()
      expect(JSON.stringify(health)).not.toContain('rabbit.internal')
      expect(health.status).toEqual('unhealthy')
    })

    it('should stay live if a persistence says that it failed', async () => {
      const store = new InMemoryPersistence()
      store.connectionHealth = () => ({ status: 'failed' })
      await start(configure(queue).withPersistence(store).build())
      expect(sut.health()).toMatchObject({
        live: true,
        ready: true,
        status: 'unhealthy',
        persistence: { status: 'down' }
      })
    })
  })

  describe('when messages are handled', () => {
    it('should say how many and for how long, and stay healthy', async () => {
      await start(withHeldHandler(queue).build())
      expect(sut.health().handling).toEqual({
        messages: 0,
        concurrency: 2,
        longestMs: 0
      })
      for (let i = 0; i < 2; i++) {
        const handling = once(events, 'handling')
        await sut.send(new TestCommand())
        await handling
      }
      await sleep(100)
      const { handling, status, ready } = sut.health()
      expect({ status, ready }).toEqual({ status: 'healthy', ready: true })
      expect(handling).toMatchObject({ messages: 2, concurrency: 2 })
      expect(handling.longestMs).toBeGreaterThanOrEqual(95)
    })
  })

  describe('when stored messages cannot be claimed', () => {
    it('should be unhealthy until they can again, and stay ready', async () => {
      const store = new UnreliablePersistence()
      await start(configure(queue).withPersistence(store).build())
      expect(probes().status).toEqual('healthy')
      store.isBroken = true
      const { live, ready, persistence, dispatcher } = await until(
        ({ status }) => status === 'unhealthy'
      )
      expect({ live, ready }).toEqual({ live: true, ready: true })
      expect(persistence).toMatchObject({
        status: 'down',
        code: 'ECONNREFUSED'
      })
      expect(dispatcher?.status).toEqual('down')
      store.isBroken = false
      const recovered = await until(({ status }) => status === 'healthy')
      expect(recovered.dispatcher?.status).toEqual('up')
    })
  })

  describe('when stored messages cannot be sent', () => {
    it('should be unhealthy until one is sent', async () => {
      await start(
        configure(queue)
          .withHandler(handlerFor(TestCommand, () => undefined))
          .build()
      )
      queue.send = async () => Promise.reject(connectionError())
      await sut.send(new TestCommand(), { deliverAfter: 100 })
      await sut.send(new TestCommand(), { deliverAfter: 100 })
      const { transport, persistence, dispatcher } = await until(
        ({ status }) => status === 'unhealthy'
      )
      expect([transport.status, persistence.status]).toEqual(['up', 'up'])
      expect(dispatcher).toMatchObject({
        status: 'down',
        reason: 'Stored messages could not be sent, so sending them is paused'
      })
      queue.send = async () => undefined
      await sut.send(new TestCommand(), { deliverAfter: 100 })
      await until(({ status }) => status === 'healthy')
    })
  })
})
