import { It, Mock, Times } from 'typemoq'
import { ContainerAdapter } from '../container'
import { Logger } from '../logger'
import { Receiver } from '../receiver'
import { deadLetter } from '../recoverability'
import { Serializer } from '../serialization'
import { testMessageTypes } from '../test'
import { TestEventClassHandler } from '../test/test-event-class-handler'
import { InMemoryQueue, Transport } from '../transport'
import { sleep } from '../util'
import { Persistence, WorkflowNameAlreadyRegistered } from '../workflow'
import { TestWorkflow } from '../workflow/test'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { BusState } from './bus-state'
import { BusAlreadyInitialized } from './error'

describe('Bus', () => {
  describe('when configuring Bus after initialization', () => {
    let sut: BusConfiguration
    let bus: BusInstance

    beforeAll(() => {
      sut = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
      bus = sut.build()
    })

    afterAll(async () => bus.dispose())

    const configurationCalls: [string, (config: BusConfiguration) => void][] = [
      ['asSendOnly', config => config.asSendOnly()],
      ['asScheduler', config => config.asScheduler()],
      [
        'withDelayedDelivery',
        config => config.withDelayedDelivery({ dispatch: false })
      ],
      ['withHandler', config => config.withHandler(TestEventClassHandler)],
      [
        'withCustomHandler',
        config =>
          config.withCustomHandler(() => undefined, {
            resolveWith: () => true
          })
      ],
      ['withWorkflow', config => config.withWorkflow({} as any)],
      ['withTransport', config => config.withTransport({} as Transport)],
      ['withLogger', config => config.withLogger(() => ({}) as Logger)],
      ['withSerializer', config => config.withSerializer({} as Serializer)],
      ['withPersistence', config => config.withPersistence({} as Persistence)],
      ['withOutbox', config => config.withOutbox()],
      ['withConcurrency', config => config.withConcurrency(2)],
      ['withContainer', config => config.withContainer({} as ContainerAdapter)],
      [
        'withMiddleware',
        config => config.withMiddleware({ incoming: async (_, next) => next() })
      ],
      [
        'withRecoverability',
        config => config.withRecoverability(() => deadLetter())
      ],
      [
        'withUnhandledMessages',
        config => config.withUnhandledMessages({ discard: true })
      ],
      [
        'withInterruptSignals',
        config => config.withInterruptSignals(['SIGUSR2'])
      ],
      ['withReceiver', config => config.withReceiver({} as Receiver)],
      ['withAutoProvision', config => config.withAutoProvision()],
      [
        'withResourceVerification',
        config => config.withResourceVerification(false)
      ]
    ]

    it.each(configurationCalls)(
      'should reject %s with BusAlreadyInitialized',
      (_, configure) => {
        expect(() => configure(sut)).toThrow(BusAlreadyInitialized)
      }
    )
  })

  describe('when configuring bus concurrency', () => {
    it('should accept a concurrency of 1', () => {
      Bus.configure().withMessageTypes(testMessageTypes).withConcurrency(1)
    })

    it('should accept a concurrency > 1', () => {
      Bus.configure().withMessageTypes(testMessageTypes).withConcurrency(10)
    })

    it('should throw an error when concurrency < 1', () => {
      expect(() =>
        Bus.configure().withMessageTypes(testMessageTypes).withConcurrency(0)
      ).toThrow()
    })
  })

  describe('when registering the same workflow twice', () => {
    it('should throw', () => {
      expect(() =>
        Bus.configure()
          .withMessageTypes(testMessageTypes)
          .withWorkflow(TestWorkflow)
          .withWorkflow(TestWorkflow)
      ).toThrow(WorkflowNameAlreadyRegistered)
    })
  })

  describe('when interrupt signals are sent', () => {
    const waitForStopped = async (bus: BusInstance) => {
      while (bus.state !== BusState.Stopped) {
        await sleep(10)
      }
    }

    it('should stop the bus on SIGINT', async () => {
      const bus = Bus.configure().withMessageTypes(testMessageTypes).build()
      await bus.initialize()
      await bus.start()
      process.emit('SIGINT')
      expect(bus.state).toBe(BusState.Stopping)
      await waitForStopped(bus)
      await bus.dispose()
    })

    it('should stop the bus on SIGTERM', async () => {
      const bus = Bus.configure().withMessageTypes(testMessageTypes).build()
      await bus.initialize()
      await bus.start()
      process.emit('SIGTERM')
      expect(bus.state).toBe(BusState.Stopping)
      await waitForStopped(bus)
      await bus.dispose()
    })

    it('should stop the bus on the signals given to withInterruptSignals', async () => {
      const bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withInterruptSignals(['SIGUSR2'])
        .build()
      await bus.initialize()
      await bus.start()
      process.emit('SIGUSR2')
      expect(bus.state).toBe(BusState.Stopping)
      await waitForStopped(bus)
      await bus.dispose()
    })
  })

  describe('when interrupt signals are configured', () => {
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGUSR2']
    const countListeners = () =>
      signals.map(signal => process.listenerCount(signal))
    let listenersBefore: number[]
    let listenersWithReplacedSignals: number[]
    let listenersWithNoSignals: number[]

    beforeAll(async () => {
      listenersBefore = countListeners()

      const replaced = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals(['SIGUSR2'])
        .build()
      await replaced.initialize()
      listenersWithReplacedSignals = countListeners()
      await replaced.dispose()

      const none = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withInterruptSignals([])
        .build()
      await none.initialize()
      listenersWithNoSignals = countListeners()
      await none.dispose()
    })

    it('should listen only for the given signals, replacing SIGINT and SIGTERM', () => {
      const [sigint, sigterm, sigusr2] = listenersBefore
      expect(listenersWithReplacedSignals).toEqual([
        sigint,
        sigterm,
        sigusr2 + 1
      ])
    })

    it('should listen for no signals when given an empty array', () => {
      expect(listenersWithNoSignals).toEqual(listenersBefore)
    })
  })

  describe('when the bus fails to stop on an interrupt signal', () => {
    const logger = Mock.ofType<Logger>()
    const stopError = new Error('Transport failed to stop')
    let bus: BusInstance

    beforeAll(async () => {
      const transport: Transport = new InMemoryQueue()
      transport.stop = async () => {
        throw stopError
      }
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withTransport(transport)
        .withLogger(() => logger.object)
        .build()
      await bus.initialize()
      await bus.start()
      process.emit('SIGINT')
      while (bus.state === BusState.Started) {
        await sleep(10)
      }
      await sleep(50)
    })

    afterAll(async () => bus.dispose())

    it('should log the error', () => {
      logger.verify(
        l =>
          l.error(
            'Failed to stop bus after an interrupt signal',
            It.isObjectWith({ signal: 'SIGINT' })
          ),
        Times.once()
      )
    })
  })

  describe('when several bus instances are initialized', () => {
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
    const busCount = 3
    let listenersBefore: number[]
    let listenersWhileInitialized: number[]
    let listenersAfterDispose: number[]

    const countListeners = () =>
      signals.map(signal => process.listenerCount(signal))

    beforeAll(async () => {
      listenersBefore = countListeners()
      const buses = new Array(busCount).fill(undefined).map(() =>
        Bus.configure()
          .withMessageTypes(testMessageTypes)
          .withLogger(() => Mock.ofType<Logger>().object)
          .build()
      )
      for (const bus of buses) {
        await bus.initialize()
      }
      listenersWhileInitialized = countListeners()
      for (const bus of buses) {
        await bus.dispose()
      }
      listenersAfterDispose = countListeners()
    })

    it('should register one listener per signal for each instance', () => {
      expect(listenersWhileInitialized).toEqual(
        listenersBefore.map(count => count + busCount)
      )
    })

    it('should remove the listeners when each instance is disposed', () => {
      expect(listenersAfterDispose).toEqual(listenersBefore)
    })
  })

  describe('when checking whether a bus can be started', () => {
    const receiver = Mock.ofType<Receiver>().object

    it('should be true for a bus that reads from its transport', () => {
      expect(Bus.configure().build().canStart).toEqual(true)
    })

    it('should be true for a scheduler', () => {
      expect(Bus.configure().asScheduler().build().canStart).toEqual(true)
    })

    it('should be false for a send-only bus', () => {
      expect(Bus.configure().asSendOnly().build().canStart).toEqual(false)
    })

    it('should be false for a bus with a receiver', () => {
      expect(Bus.configure().withReceiver(receiver).build().canStart).toEqual(
        false
      )
    })
  })

  describe('when disposing the bus', () => {
    describe('after its been initialized', () => {
      it('should dispose', async () => {
        const bus = Bus.configure().withMessageTypes(testMessageTypes).build()
        await bus.initialize()
        await bus.dispose()
      })
    })
  })
})
