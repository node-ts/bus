import { AsyncResource } from 'node:async_hooks'
import { EventEmitter, once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { BusMiddleware } from '../middleware'
import {
  LifecycleQueue,
  LifecycleStep,
  TestCommand,
  TestEvent,
  testMessageTypes
} from '../test'
import { InMemoryPersistence, defineWorkflow } from '../workflow'
import { RunTask } from '../workflow/test/run-task'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { BusState } from './bus-state'
import { InvalidBusState, InvalidOperation } from './error'

const connectionError = new Error('The broker is down')
const fail = async () => Promise.reject(connectionError)

/**
 * A promise and what settles it, for a step to wait for
 */
const createGate = () => {
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  return { wait: async () => promise, open: resolve, fail: reject }
}

const errorOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )

const errorsOfSending = async (bus: BusInstance) =>
  Promise.all([
    errorOf(bus.send(new TestCommand())),
    errorOf(bus.publish(new TestEvent()))
  ])

describe('BusInstance', () => {
  jest.setTimeout(10_000)

  const createSut = (
    configure: (
      configuration: BusConfiguration
    ) => BusConfiguration = configuration => configuration
  ) => {
    const queue = new LifecycleQueue()
    const logger = Mock.ofType<Logger>()
    const events = new EventEmitter()
    let handling = 0
    let mostHandledAtOnce = 0
    const bus: BusInstance = configure(
      Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => logger.object)
        .withConcurrency(1)
        .withTransport(queue)
        .withHandler(
          handlerFor(TestEvent, async () => {
            mostHandledAtOnce = Math.max(mostHandledAtOnce, ++handling)
            // For long enough that a second worker would handle another at the same time
            await new Promise(resolve => setImmediate(resolve))
            handling--
            events.emit('handled')
          })
        )
    ).build()
    return {
      bus,
      queue,
      logger,
      mostHandledAtOnce: () => mostHandledAtOnce,
      handleOne: async () => {
        const handled = once(events, 'handled')
        await bus.publish(new TestEvent())
        await handled
      },
      handleTwo: async () => {
        await Promise.all([
          bus.publish(new TestEvent()),
          bus.publish(new TestEvent())
        ])
        await queue.idle()
      }
    }
  }

  describe('when stop() is called while its workers wait to read an empty queue again', () => {
    let warnings: Error[]
    let stopTookMs: number
    let handledAfterRestart: boolean

    beforeAll(async () => {
      warnings = []
      const collect = (warning: Error) => warnings.push(warning)
      process.on('warning', collect)
      const { bus, queue, handleOne } = createSut(c => c.withConcurrency(20))
      const readNextMessage = queue.readNextMessage.bind(queue)
      let reads = 0
      let onEveryWorkerRead = () => {}
      const everyWorkerRead = new Promise<void>(resolve => {
        onEveryWorkerRead = resolve
      })
      // Comes back at once with nothing, as a short polling transport does
      queue.readNextMessage = async () => {
        if (++reads === 20) {
          setImmediate(onEveryWorkerRead)
        }
        return undefined
      }
      await bus.initialize()
      await bus.start()
      await everyWorkerRead

      const stopping = performance.now()
      await bus.stop()
      stopTookMs = performance.now() - stopping

      queue.readNextMessage = readNextMessage
      await bus.start()
      await handleOne()
      handledAfterRestart = true
      await bus.dispose()
      process.off('warning', collect)
    })

    it('should stop without waiting for them', () => {
      expect(stopTookMs).toBeLessThan(300)
    })

    it('should handle messages once it is started again', () => {
      expect(handledAfterRestart).toEqual(true)
    })

    it('should not cause a warning of Node', () => {
      expect(warnings).toEqual([])
    })
  })

  describe('when the bus is started again and reads of its queue come back at once with nothing', () => {
    const concurrency = 5
    let reads = 0

    beforeAll(async () => {
      const { bus, queue } = createSut(c => c.withConcurrency(concurrency))
      const events = new EventEmitter()
      queue.readNextMessage = async () => {
        // Lets the test run even if the workers never wait
        await new Promise(resolve => setImmediate(resolve))
        if (++reads === concurrency) {
          events.emit('every worker read')
        }
        return undefined
      }
      await bus.initialize()
      await bus.start()
      await bus.stop()

      reads = 0
      const everyWorkerRead = once(events, 'every worker read')
      await bus.start()
      await everyWorkerRead
      for (let turn = 0; turn < 100; turn++) {
        await new Promise(resolve => setImmediate(resolve))
      }
      await bus.dispose()
    })

    it('should wait before each worker reads again', () => {
      // Without the wait, each reads about 100 times. A slow machine could be past the first wait.
      expect(reads).toBeLessThan(concurrency * 10)
    })
  })

  describe('when the transport fails to connect', () => {
    describe.each<[string, (bus: BusInstance) => Promise<unknown>]>([
      ['initialize()', async bus => bus.initialize()],
      ['provision()', async bus => bus.provision()],
      ['prune()', async bus => bus.prune()]
    ])('and %s is called again', (name, call) => {
      const { bus, queue, handleOne } = createSut()
      let firstError: unknown

      beforeAll(async () => {
        // The in-memory queue has nothing to provision or prune, and then the bus wouldn't connect it
        Object.assign(queue, {
          provision: async () => ({ adapter: name, resources: [] }),
          prune: async () => ({
            adapter: name,
            resources: [],
            removed: [],
            failed: [],
            notFound: []
          })
        })
        queue.next.connect = fail
        firstError = await errorOf(call(bus))
        await call(bus)
      })

      afterAll(async () => bus.dispose())

      it('should reject with the error of the transport the first time', () => {
        expect(firstError).toBe(connectionError)
      })

      it('should connect again', () => {
        expect(queue.count('connect')).toEqual(2)
      })

      it('should receive messages once it is started', async () => {
        if (name !== 'initialize()') {
          await bus.initialize()
        }
        await bus.start()
        await handleOne()
        expect(queue.count('connect')).toEqual(2)
      })
    })
  })

  describe('when a step after connecting fails', () => {
    const { bus, queue, handleOne } = createSut()

    beforeAll(async () => {
      queue.next.initialize = fail
      await expect(bus.initialize()).rejects.toBe(connectionError)
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => bus.dispose())

    it('should only connect once', () => {
      expect(queue.count('connect')).toEqual(1)
    })

    it('should receive messages', async () => {
      await expect(handleOne()).resolves.toBeUndefined()
    })
  })

  describe('when the bus is provisioned and initialized at the same time', () => {
    const { bus, queue } = createSut()
    let connectedBeforeUse: boolean
    let secondError: unknown

    beforeAll(async () => {
      const gate = createGate()
      let isConnected = false
      queue.next.connect = async () => {
        await gate.wait()
        isConnected = true
      }
      queue.next.initialize = async () => {
        connectedBeforeUse = isConnected
      }
      Object.assign(queue, {
        provision: async () => ({ adapter: 'test', resources: [] })
      })
      const calls = Promise.all([
        bus.provision(),
        bus.initialize(),
        errorOf(bus.initialize())
      ])
      gate.open()
      ;[, , secondError] = await calls
    })

    afterAll(async () => bus.dispose())

    it('should connect once, before the transport is used', () => {
      expect(queue.count('connect')).toEqual(1)
      expect(connectedBeforeUse).toEqual(true)
    })

    it('should only initialize it once', () => {
      expect(secondError).toBeInstanceOf(InvalidOperation)
      expect(queue.count('initialize')).toEqual(1)
    })
  })

  describe('when the bus is started while it is stopping', () => {
    const { bus, queue, handleTwo, mostHandledAtOnce } = createSut()
    let stateWhileWaiting: BusState
    let secondStartError: unknown

    beforeAll(async () => {
      await bus.initialize()
      await bus.start()
      const gate = createGate()
      queue.next.stop = gate.wait
      const stopping = bus.stop()
      const starting = bus.start()
      stateWhileWaiting = bus.state
      secondStartError = await errorOf(bus.start())
      gate.open()
      await Promise.all([stopping, starting])
    })

    it('should be starting until it has stopped', () => {
      expect(stateWhileWaiting).toEqual(BusState.Starting)
      expect(queue.hasOverlapped).toEqual(false)
    })

    it('should refuse to start twice', () => {
      expect(secondStartError).toBeInstanceOf(InvalidBusState)
    })

    it('should handle messages, without the workers of the first start', async () => {
      await handleTwo()
      expect(bus.state).toEqual(BusState.Started)
      expect(mostHandledAtOnce()).toEqual(1)
    })

    it('should stop and dispose', async () => {
      await bus.stop()
      await bus.dispose()
      expect(bus.state).toEqual(BusState.Stopped)
    })
  })

  describe('when the bus is stopped while it is stopping', () => {
    const stopBoth = async (stop: () => Promise<void>) => {
      const { bus, queue } = createSut()
      await bus.initialize()
      await bus.start()
      const gate = createGate()
      queue.next.stop = async () => {
        await gate.wait()
        await stop()
      }
      const stopping = errorOf(bus.stop())
      let isAgainStopped = false
      const stoppingAgain = errorOf(bus.stop()).finally(
        () => (isAgainStopped = true)
      )
      await new Promise(resolve => setImmediate(resolve))
      expect(isAgainStopped).toEqual(false)
      gate.open()
      const errors = await Promise.all([stopping, stoppingAgain])
      expect(bus.state).toEqual(BusState.Stopped)
      expect(queue.count('stop')).toEqual(1)
      await bus.dispose()
      return errors
    }

    it('should wait for the same stop', async () => {
      expect(await stopBoth(async () => undefined)).toEqual([
        undefined,
        undefined
      ])
    })

    it('should reject if that does', async () => {
      expect(await stopBoth(fail)).toEqual([connectionError, connectionError])
    })
  })

  describe('when the bus is stopped again before it could start', () => {
    const { bus, queue } = createSut()

    beforeAll(async () => {
      await bus.initialize()
      await bus.start()
      const gate = createGate()
      queue.next.stop = gate.wait
      const calls = [bus.stop(), bus.start(), bus.stop()]
      gate.open()
      await Promise.all(calls)
    })

    afterAll(async () => bus.dispose())

    it('should stay stopped', () => {
      expect(bus.state).toEqual(BusState.Stopped)
      expect(queue.count('start')).toEqual(1)
      expect(queue.count('stop')).toEqual(1)
    })
  })

  describe('when the bus is stopped and started again before it could start', () => {
    const { bus, queue, handleTwo, mostHandledAtOnce } = createSut()

    beforeAll(async () => {
      await bus.initialize()
      await Promise.all([bus.start(), bus.stop(), bus.start()])
    })

    afterAll(async () => bus.dispose())

    it('should be started once', async () => {
      await handleTwo()
      expect(bus.state).toEqual(BusState.Started)
      expect(queue.count('start')).toEqual(1)
      expect(mostHandledAtOnce()).toEqual(1)
    })
  })

  describe('when the transport fails to start', () => {
    const { bus, queue, handleOne } = createSut()

    beforeAll(async () => {
      await bus.initialize()
      queue.next.start = fail
      await expect(bus.start()).rejects.toBe(connectionError)
    })

    afterAll(async () => bus.dispose())

    it('should start when it is tried again', async () => {
      expect(bus.state).toEqual(BusState.Stopped)
      await bus.start()
      await handleOne()
    })
  })

  describe('when the transport fails to stop', () => {
    const { bus, queue, handleTwo, mostHandledAtOnce } = createSut()

    beforeAll(async () => {
      await bus.initialize()
      await bus.start()
      queue.next.stop = fail
      await expect(bus.stop()).rejects.toBe(connectionError)
    })

    afterAll(async () => bus.dispose())

    it('should start again, without the workers of the first start', async () => {
      expect(bus.state).toEqual(BusState.Stopped)
      await bus.start()
      await handleTwo()
      expect(mostHandledAtOnce()).toEqual(1)
    })
  })

  describe('when the bus is disposed', () => {
    describe.each<
      [
        string,
        (sut: ReturnType<typeof createSut>) => Promise<unknown>,
        LifecycleStep[]
      ]
    >([
      ['before it is initialized', async () => undefined, ['dispose']],
      [
        'once it is initialized',
        async ({ bus }) => bus.initialize(),
        ['connect', 'initialize', 'dispose']
      ],
      [
        'once it is started',
        async ({ bus }) => {
          await bus.initialize()
          await bus.start()
        },
        ['connect', 'initialize', 'start', 'stop', 'dispose']
      ],
      [
        'once it is stopped',
        async ({ bus }) => {
          await bus.initialize()
          await bus.start()
          await bus.stop()
        },
        ['connect', 'initialize', 'start', 'stop', 'dispose']
      ],
      [
        'while it is starting',
        async ({ bus, queue }) => {
          await bus.initialize()
          queue.next.start = async () =>
            new Promise(resolve => setImmediate(resolve))
          void bus.start()
        },
        ['connect', 'initialize', 'start', 'stop', 'dispose']
      ],
      [
        'while it is stopping',
        async ({ bus, queue }) => {
          await bus.initialize()
          await bus.start()
          queue.next.stop = async () =>
            new Promise(resolve => setImmediate(resolve))
          void bus.stop()
        },
        ['connect', 'initialize', 'start', 'stop', 'dispose']
      ],
      [
        'while it waits to start again',
        async ({ bus, queue }) => {
          await bus.initialize()
          await bus.start()
          queue.next.stop = async () =>
            new Promise(resolve => setImmediate(resolve))
          void bus.stop()
          void bus.start()
        },
        ['connect', 'initialize', 'start', 'stop', 'dispose']
      ]
    ])('%s', (_name, arrange, steps) => {
      const sut = createSut()

      beforeAll(async () => {
        await arrange(sut)
        await Promise.all([sut.bus.dispose(), sut.bus.dispose()])
        await sut.bus.dispose()
      })

      it('should close the transport once, after everything else', () => {
        expect(sut.queue.steps).toEqual(steps)
        expect(sut.queue.hasOverlapped).toEqual(false)
        expect(sut.queue.wasOutOfTime).toEqual(false)
      })

      it.each([
        ['initialized', async () => sut.bus.initialize()],
        ['provisioned', async () => sut.bus.provision()],
        ['pruned', async () => sut.bus.prune()],
        ['started', async () => sut.bus.start()]
      ])('should not be %s after it', async (_action, call) => {
        await expect(call()).rejects.toBeInstanceOf(InvalidOperation)
        expect(sut.queue.steps).toEqual(steps)
      })

      it('should refuse to send and publish after it, and say why', async () => {
        for (const error of await errorsOfSending(sut.bus)) {
          expect(error).toBeInstanceOf(InvalidOperation)
          expect(String(error)).toMatch(/has been disposed/)
        }
      })
    })

    describe('while a message is being handled', () => {
      let sendError: unknown

      beforeAll(async () => {
        const gate = createGate()
        const handling = createGate()
        const { bus } = createSut(configuration =>
          configuration.withHandler(
            handlerFor(TestCommand, async () => {
              handling.open()
              await gate.wait()
              sendError = await errorOf(bus.publish(new TestEvent()))
            })
          )
        )
        await bus.initialize()
        await bus.start()
        await bus.send(new TestCommand())
        await handling.wait()
        const disposing = bus.dispose()
        gate.open()
        await disposing
      })

      it('should let its handler send', () => {
        expect(sendError).toBeUndefined()
      })
    })

    describe('while it is connecting', () => {
      const { bus, queue } = createSut(configuration =>
        configuration.withInterruptSignals(['SIGUSR2'])
      )
      let initializeError: unknown
      let listenersBefore: number

      beforeAll(async () => {
        listenersBefore = process.listenerCount('SIGUSR2')
        const gate = createGate()
        const connecting = createGate()
        queue.next.connect = async () => {
          connecting.open()
          await gate.wait()
        }
        const initializing = errorOf(bus.initialize())
        await connecting.wait()
        const disposing = bus.dispose()
        gate.open()
        await disposing
        initializeError = await initializing
      })

      it('should close the transport once it has connected', () => {
        expect(queue.steps.at(0)).toEqual('connect')
        expect(queue.steps.at(-1)).toEqual('dispose')
        expect(queue.hasOverlapped).toEqual(false)
      })

      it('should reject initialize()', () => {
        expect(initializeError).toBeInstanceOf(InvalidOperation)
      })

      it('should leave no signal listeners', () => {
        expect(process.listenerCount('SIGUSR2')).toEqual(listenersBefore)
      })
    })

    describe('and the transport fails to stop and to close', () => {
      const disposePersistence = jest.fn(async () => undefined)
      const { bus, queue } = createSut(configuration =>
        configuration.withPersistence(
          Object.assign(new InMemoryPersistence(), {
            dispose: disposePersistence
          })
        )
      )

      beforeAll(async () => {
        await bus.initialize()
        await bus.start()
        queue.next.stop = async () => Promise.reject(new Error('Not stopped'))
        queue.next.dispose = fail
        await expect(bus.dispose()).rejects.toBe(connectionError)
      })

      it('should still close the persistence', () => {
        expect(disposePersistence).toHaveBeenCalledTimes(1)
      })

      it('should close the transport when it is tried again', async () => {
        await bus.dispose()
        expect(queue.count('dispose')).toEqual(2)
        expect(disposePersistence).toHaveBeenCalledTimes(1)
      })
    })

    describe('and the persistence fails to close', () => {
      const disposePersistence = jest.fn(async () => undefined)
      const { bus } = createSut(configuration =>
        configuration.withPersistence(
          Object.assign(new InMemoryPersistence(), {
            dispose: disposePersistence.mockImplementationOnce(fail)
          })
        )
      )

      beforeAll(async () => {
        await expect(bus.dispose()).rejects.toBe(connectionError)
      })

      it('should close it when it is tried again', async () => {
        await bus.dispose()
        await bus.dispose()
        expect(disposePersistence).toHaveBeenCalledTimes(2)
      })
    })
  })

  describe('when sending and publishing before it is initialized', () => {
    const refused = [expect.any(InvalidOperation), expect.any(InvalidOperation)]

    it('should refuse, and say to call initialize()', async () => {
      const { bus } = createSut()
      const errors = await errorsOfSending(bus)
      expect(errors).toEqual(refused)
      expect(String(errors[0])).toMatch(/Call initialize\(\)/)
    })

    it('should refuse while it is being initialized, and send afterwards', async () => {
      const { bus, queue, handleOne } = createSut()
      const gate = createGate()
      const connecting = createGate()
      queue.next.connect = async () => {
        connecting.open()
        await gate.wait()
      }
      const initializing = bus.initialize()
      await connecting.wait()
      expect(await errorsOfSending(bus)).toEqual(refused)
      gate.open()
      await initializing
      await bus.start()
      await handleOne()
      await bus.dispose()
    })

    it('should refuse to receive, without calling the receiver', async () => {
      const receive = jest.fn(async () => [])
      const { bus } = createSut(configuration =>
        configuration.withReceiver({ receive })
      )
      const error = await errorOf(bus.receive({}))
      expect(error).toBeInstanceOf(InvalidOperation)
      expect(String(error)).toMatch(/Call initialize\(\)/)
      expect(receive).not.toHaveBeenCalled()
    })

    it('should refuse after it could not be initialized', async () => {
      const { bus, queue } = createSut()
      queue.next.connect = fail
      await errorOf(bus.initialize())
      expect(await errorsOfSending(bus)).toEqual(refused)
    })

    it('should refuse on a send-only bus, and send once it is initialized', async () => {
      const { bus } = createSut(configuration => configuration.asSendOnly())
      expect(await errorsOfSending(bus)).toEqual(refused)
      await bus.initialize()
      expect(await errorsOfSending(bus)).toEqual([undefined, undefined])
      await bus.dispose()
    })
  })

  describe('when the bus is disposed while something does not answer', () => {
    // The longest the bus waits for the broker and database, which is over the 20 s an SQS long poll can take
    const limitMs = 25_000

    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    const never = async () => new Promise<void>(() => undefined)

    const giveUpOnNext = async (_context: unknown, next: () => Promise<void>) =>
      Promise.race([next(), Promise.resolve()])

    /**
     * Calls `dispose()`, and expects it to settle once this long has passed, and not before
     */
    const expectDisposedAfter = async (bus: BusInstance, ms: number) => {
      let isDisposed = false
      const disposing = bus.dispose().then(() => (isDisposed = true))
      await jest.advanceTimersByTimeAsync(ms - 1)
      expect(isDisposed).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(isDisposed).toEqual(true)
      await disposing
    }

    it.each<LifecycleStep>(['connect', 'initialize'])(
      'should give up on a transport whose %s() never settles',
      async step => {
        const { bus, queue } = createSut()
        queue.next[step] = never
        bus.initialize().catch(() => undefined)
        await jest.advanceTimersByTimeAsync(1)
        await expectDisposedAfter(bus, limitMs)
        expect(queue.wasOutOfTime).toEqual(true)
      }
    )

    it.each<LifecycleStep>(['start', 'stop'])(
      'should give up on a transport whose %s() never settles',
      async step => {
        const { bus, queue } = createSut()
        await bus.initialize()
        queue.next[step] = never
        void bus.start()
        await jest.advanceTimersByTimeAsync(1)
        await expectDisposedAfter(bus, limitMs)
        expect(queue.wasOutOfTime).toEqual(true)
      }
    )

    it('should give up on a read that never returns', async () => {
      const { bus, queue } = createSut()
      queue.readNextMessage = async () => new Promise(() => undefined)
      await bus.initialize()
      await bus.start()
      await jest.advanceTimersByTimeAsync(1)
      await expectDisposedAfter(bus, limitMs)
    })

    it('should give up on settling a message, and log which it was', async () => {
      const { bus, queue, logger } = createSut()
      queue.settling = never
      await bus.initialize()
      await bus.start()
      await bus.publish(new TestEvent(), { messageId: 'unsettled' })
      await jest.advanceTimersByTimeAsync(100)
      await expectDisposedAfter(bus, limitMs)
      expect(queue.wasOutOfTime).toEqual(true)
      logger.verify(
        l =>
          l.error(
            It.is<string>(m => m.includes('did not answer')),
            It.is<{ unsettledMessages: { messageId: string }[] }>(
              ({ unsettledMessages }) =>
                unsettledMessages[0]?.messageId === 'unsettled'
            )
          ),
        Times.once()
      )
    })

    it('should give up on a store that never answers the dispatcher', async () => {
      const persistence = new InMemoryPersistence()
      const signals: boolean[] = []
      const { bus } = createSut(configuration =>
        configuration.withPersistence(
          Object.assign(persistence, {
            claimDueOutgoingMessages: never,
            dispose: async ({ signal }: { signal: AbortSignal }) => {
              signals.push(signal.aborted)
            }
          })
        )
      )
      await bus.initialize()
      await bus.start()
      await jest.advanceTimersByTimeAsync(100)
      await expectDisposedAfter(bus, limitMs)
      expect(signals).toEqual([true])
    })

    it('should tell a transport that is closing once the time is up', async () => {
      const { bus, queue } = createSut()
      const closing = createGate()
      Object.assign(queue, {
        dispose: async ({ signal }: { signal: AbortSignal }) => {
          signal.addEventListener('abort', () => closing.open())
          await closing.wait()
        }
      })
      await bus.initialize()
      await expectDisposedAfter(bus, limitMs)
    })

    it('should wait for a handler for as long as it takes, and then settle its message', async () => {
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration.withHandler(handlerFor(TestCommand, handler.wait))
      )
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      let isDisposed = false
      const disposing = bus.dispose().then(() => (isDisposed = true))
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      expect(isDisposed).toEqual(false)
      expect(queue.depth).toEqual(1)
      handler.open()
      await jest.advanceTimersByTimeAsync(1_000)
      await disposing
      expect(queue.depth).toEqual(0)
      expect(queue.wasOutOfTime).toEqual(false)
    })

    it('should wait for the handler of a message that it was still reading', async () => {
      const reading = createGate()
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration.withHandler(handlerFor(TestCommand, handler.wait))
      )
      const read = queue.readNextMessage.bind(queue)
      queue.readNextMessage = async () => {
        await reading.wait()
        return read()
      }
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      const disposing = bus.dispose()
      reading.open()
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      expect(queue.count('dispose')).toEqual(0)
      handler.open()
      await jest.advanceTimersByTimeAsync(1_000)
      await disposing
      expect(queue.wasOutOfTime).toEqual(false)
    })

    it.each<[string, 'getWorkflowState' | 'saveWorkflowState']>([
      ['read', 'getWorkflowState'],
      ['save', 'saveWorkflowState']
    ])(
      'should give up on a store that never answers a %s of workflow state',
      async (_name, method) => {
        const { bus, queue } = createSut(configuration =>
          configuration
            .withPersistence(
              Object.assign(new InMemoryPersistence(), { [method]: never })
            )
            .withWorkflow(
              defineWorkflow(TestWorkflowState)
                .startedBy(TestCommand, () => ({ property1: 'started' }))
                .when(
                  RunTask,
                  { lookup: ({ value }) => value, mapsTo: 'property1' },
                  () => ({})
                )
            )
        )
        await bus.initialize()
        await bus.start()
        await bus.send(
          method === 'getWorkflowState' ? new RunTask('a') : new TestCommand()
        )
        await jest.advanceTimersByTimeAsync(100)
        await expectDisposedAfter(bus, limitMs)
        expect(queue.wasOutOfTime).toEqual(true)
      }
    )

    it('should wait for a workflow for as long as it takes', async () => {
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration.withPersistence(new InMemoryPersistence()).withWorkflow(
          defineWorkflow(TestWorkflowState).startedBy(TestCommand, async () => {
            await handler.wait()
            return { property1: 'started' }
          })
        )
      )
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      const disposing = bus.dispose()
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      handler.open()
      await jest.advanceTimersByTimeAsync(1_000)
      await disposing
      expect(queue.wasOutOfTime).toEqual(false)
      expect(queue.depth).toEqual(0)
    })

    it.each<[string, (work: () => Promise<void>) => BusMiddleware]>([
      [
        'incoming middleware before next()',
        work => ({
          incoming: async (_context, next) => {
            await work()
            await next()
          }
        })
      ],
      [
        'incoming middleware after next()',
        work => ({
          incoming: async (_context, next) => {
            await next()
            await work()
          }
        })
      ],
      [
        'handler middleware',
        work => ({
          handler: async (_context, next) => {
            await work()
            await next()
          }
        })
      ]
    ])(
      'should wait for %s for as long as it takes, and then settle the message',
      async (_name, createMiddleware) => {
        const work = createGate()
        const { bus, queue } = createSut(configuration =>
          configuration.withMiddleware(createMiddleware(work.wait))
        )
        await bus.initialize()
        await bus.start()
        await bus.publish(new TestEvent())
        await jest.advanceTimersByTimeAsync(100)
        const disposing = bus.dispose()
        await jest.advanceTimersByTimeAsync(4 * limitMs)
        expect(queue.depth).toEqual(1)
        work.open()
        await jest.advanceTimersByTimeAsync(1_000)
        await disposing
        expect(queue.wasOutOfTime).toEqual(false)
        expect(queue.depth).toEqual(0)
      }
    )

    it('should give up on a store that never begins a transaction, while middleware waits for next()', async () => {
      const { bus, queue } = createSut(configuration =>
        configuration
          .withPersistence(
            Object.assign(new InMemoryPersistence(), {
              beginTransaction: never
            })
          )
          .withOutbox()
          .withMiddleware({ incoming: async (_context, next) => next() })
      )
      await bus.initialize()
      await bus.start()
      await bus.publish(new TestEvent())
      await jest.advanceTimersByTimeAsync(100)
      await expectDisposedAfter(bus, limitMs)
      expect(queue.wasOutOfTime).toEqual(true)
    })

    /**
     * Has the persistence record when it's closed, which it is at once, unlike a connection pool that waits for its
     * connections
     */
    const withRecordingPersistence =
      (closed: () => void) => (configuration: BusConfiguration) =>
        configuration
          .withPersistence(
            Object.assign(new InMemoryPersistence(), {
              dispose: async () => closed()
            })
          )
          .withOutbox()

    it('should wait for the work of a transaction(), and then close the persistence', async () => {
      const work = createGate()
      const steps: string[] = []
      const { bus } = createSut(
        withRecordingPersistence(() => steps.push('closed'))
      )
      await bus.initialize()
      const transaction = bus
        .transaction(work.wait)
        .then(() => steps.push('committed'))
      const disposing = bus.dispose()
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      expect(steps).toEqual([])
      work.open()
      await Promise.all([transaction, disposing])
      expect(steps).toEqual(['committed', 'closed'])
    })

    it('should not wait for a transaction() that begins after it is called', async () => {
      let requests: NodeJS.Timeout | undefined
      const { bus, queue } = createSut(configuration =>
        configuration
          .withPersistence(new InMemoryPersistence())
          .withOutbox()
          .withHandler(
            // Even when a handler that has ended set up what calls it
            handlerFor(TestCommand, () => {
              requests = setInterval(
                // Fake timers don't keep the async context, as real ones do
                AsyncResource.bind(
                  () =>
                    void bus.transaction(
                      async () =>
                        new Promise(resolve => setTimeout(resolve, 5_000))
                    )
                ),
                10_000
              )
            })
          )
      )
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      queue.next.stop = never
      await expectDisposedAfter(bus, limitMs)
      expect(requests).toBeDefined()
      clearInterval(requests)
    })

    it.each<[string, BusMiddleware]>([
      ['incoming middleware', { incoming: giveUpOnNext }],
      ['handler middleware', { handler: giveUpOnNext }]
    ])(
      'should wait for a handler when %s gave up on next(), and then close',
      async (_name, middleware) => {
        const handler = createGate()
        const steps: string[] = []
        const { bus, queue } = createSut(configuration =>
          withRecordingPersistence(() => steps.push('closed'))(configuration)
            .withMiddleware(middleware)
            .withHandler(
              handlerFor(TestCommand, async () => {
                await handler.wait()
                steps.push('handled')
              })
            )
        )
        await bus.initialize()
        await bus.start()
        await bus.send(new TestCommand())
        await jest.advanceTimersByTimeAsync(100)
        expect(queue.depth).toEqual(0)
        const disposing = bus.dispose()
        await jest.advanceTimersByTimeAsync(4 * limitMs)
        expect(steps).toEqual([])
        expect(queue.count('dispose')).toEqual(0)
        handler.open()
        await jest.advanceTimersByTimeAsync(1)
        await disposing
        expect(steps).toEqual(['handled', 'closed'])
        expect(queue.wasOutOfTime).toEqual(false)
      }
    )

    it('should wait for a message from a receiver', async () => {
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration
          .withHandler(handlerFor(TestCommand, handler.wait))
          .withReceiver({
            receive: async () => ({
              id: undefined,
              domainMessage: new TestCommand(),
              attributes: { attributes: {}, stickyAttributes: {} },
              raw: {},
              failedAttempts: 0
            })
          })
      )
      await bus.initialize()
      const receiving = bus.receive({})
      const disposing = bus.dispose()
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      expect(queue.count('dispose')).toEqual(0)
      handler.open()
      await Promise.all([receiving, disposing])
      expect(queue.wasOutOfTime).toEqual(false)
    })

    it('should stop waiting for the broker when it is only stopped too, once its handlers end', async () => {
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration.withHandler(handlerFor(TestCommand, handler.wait))
      )
      queue.settling = never
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      let isStopped = false
      const stopping = bus.stop().then(() => (isStopped = true))
      await jest.advanceTimersByTimeAsync(4 * limitMs)
      handler.open()
      await jest.advanceTimersByTimeAsync(limitMs - 1)
      expect(isStopped).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      await stopping
      expect(bus.state).toEqual(BusState.Stopping)
      expect(queue.count('dispose')).toEqual(0)
    })

    it('should start the time again once a handler ends', async () => {
      const handler = createGate()
      const { bus, queue } = createSut(configuration =>
        configuration.withHandler(handlerFor(TestCommand, handler.wait))
      )
      queue.settling = never
      await bus.initialize()
      await bus.start()
      await bus.send(new TestCommand())
      await jest.advanceTimersByTimeAsync(100)
      let isDisposed = false
      const disposing = bus.dispose().then(() => (isDisposed = true))
      await jest.advanceTimersByTimeAsync(limitMs - 1)
      handler.open()
      await jest.advanceTimersByTimeAsync(limitMs - 1)
      expect(isDisposed).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(isDisposed).toEqual(true)
      await disposing
    })
  })
})
