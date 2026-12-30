import { handlerFor } from '../handler'
import { BusMiddleware } from '../middleware'
import { TransactionRollbackReason, TransactionRolledBack } from '../outbox'
import {
  createStoredMessage,
  LifecycleQueue,
  RecordingLogger,
  TestCommand,
  TestEvent,
  testMessageTypes
} from '../test'
import { MessageNotSendable, TransportMessage } from '../transport'
import { DisposeOptions } from '../util'
import { defineWorkflow, InMemoryPersistence } from '../workflow'
import { TestWorkflowState } from '../workflow/test/test-workflow-state'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import {
  BusShuttingDown,
  SendTimedOutAtShutdown,
  ShutdownTimeoutPassed,
  TransactionOutcomeUnknown
} from './error'

const TIMEOUT_MS = 10_000
/**
 * How long before that handlers are told to stop
 */
const ENDING_MS = 2_000
/**
 * How long the bus waits for its broker, when that's all it waits for
 */
const BROKER_MS = 25_000

const never = async () => new Promise<void>(() => undefined)
const neverAnswer = async () => new Promise<never>(() => undefined)

const createGate = () => {
  const { promise, resolve } = Promise.withResolvers<void>()
  return { wait: async () => promise, open: resolve }
}

const errorOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )

/**
 * Measures how long something takes on the fake clock. It advances that clock for as long as it needs, up to a limit.
 * @returns the time it took, or undefined if it isn't done after 10 minutes
 */
const timeOf = async (
  start: () => Promise<unknown>
): Promise<number | undefined> => {
  const startedAt = performance.now()
  let took: number | undefined
  const done = start().then(() => (took = performance.now() - startedAt))
  while (took === undefined && performance.now() - startedAt < 600_000) {
    await jest.advanceTimersByTimeAsync(100)
  }
  if (took !== undefined) {
    await done
  }
  return took
}

describe('BusInstance', () => {
  let logger: RecordingLogger
  let queue: LifecycleQueue

  const createSut = async (
    configure: (configuration: BusConfiguration) => BusConfiguration,
    timeoutMs: number | undefined = TIMEOUT_MS
  ): Promise<BusInstance> => {
    logger = new RecordingLogger()
    queue = new LifecycleQueue()
    const configuration = configure(
      Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(logger.factory)
        .withTransport(queue)
    )
    if (timeoutMs) {
      configuration.withShutdownTimeout(timeoutMs)
    }
    const sut = configuration.build()
    await sut.initialize()
    return sut
  }

  /**
   * Starts a bus and has it begin to handle a message
   */
  const beginHandling = async (sut: BusInstance) => {
    await sut.start()
    await sut.send(new TestCommand(), { messageId: 'hanging-id' })
    await jest.advanceTimersByTimeAsync(100)
  }

  const withHandler =
    (handle: () => Promise<void>) => (configuration: BusConfiguration) =>
      configuration.withHandler(handlerFor(TestCommand, handle))

  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(() => {
    jest.useRealTimers()
  })

  describe.each<[string, (c: BusConfiguration) => BusConfiguration]>([
    ['a handler', withHandler(never)],
    [
      'incoming middleware',
      configuration =>
        withHandler(async () => undefined)(configuration).withMiddleware({
          incoming: never
        })
    ],
    [
      'handler middleware',
      configuration =>
        withHandler(async () => undefined)(configuration).withMiddleware({
          handler: never
        } satisfies BusMiddleware)
    ]
  ])('when %s never ends', (_name, configure) => {
    it('should give up in stop() and then dispose() within one budget', async () => {
      const sut = await createSut(configure)
      await beginHandling(sut)
      expect(await timeOf(async () => sut.stop())).toBeCloseTo(TIMEOUT_MS, -3)
      expect(queue.count('dispose')).toEqual(0)
      expect(await timeOf(async () => sut.dispose())).toBeLessThanOrEqual(100)
      expect(queue.wasOutOfTime).toEqual(true)
    })

    it('should log once which message it was, and the setting', async () => {
      const sut = await createSut(configure)
      await beginHandling(sut)
      await timeOf(async () => sut.stop())
      await timeOf(async () => sut.dispose())
      const logs = logger.holding("didn't end in the time")
      expect(logs).toHaveLength(1)
      expect(logs[0]).toMatch(/^error/)
      expect(logs[0]).toContain('hanging-id')
      expect(logs[0]).toContain(TestCommand.NAME)
      expect(logs[0]).toContain('numTransactions: 0')
      expect(logger.holding('did not answer in time')).toEqual([])
    })
  })

  describe('when the work of a transaction() never ends', () => {
    it('should give up in dispose(), and log how many there were', async () => {
      const sut = await createSut(configuration =>
        configuration.withPersistence(new InMemoryPersistence()).withOutbox()
      )
      void sut.transaction(never)
      void sut.transaction(never)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS,
        -3
      )
      expect(logger.holding('numTransactions: 2')).toHaveLength(1)
    })
  })

  describe('when stop() and dispose() are called', () => {
    it('should count the time they share once', async () => {
      const sut = await createSut(withHandler(never))
      await beginHandling(sut)
      void sut.stop()
      await jest.advanceTimersByTimeAsync(4_000)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS - 4_000,
        -3
      )
    })

    it('should not count the time between them', async () => {
      const sut = await createSut(configuration =>
        configuration.withPersistence(new InMemoryPersistence()).withOutbox()
      )
      await sut.start()
      queue.next.stop = async () =>
        new Promise(resolve => setTimeout(resolve, 4_000))
      await timeOf(async () => sut.stop())
      await jest.advanceTimersByTimeAsync(10 * TIMEOUT_MS)
      sut.transaction(never).catch(() => undefined)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS - 4_000,
        -3
      )
    })
  })

  describe('when the bus is started again', () => {
    it('should have all of the time again, and not tell new handlers to stop', async () => {
      const signals: AbortSignal[] = []
      const first = createGate()
      const sut = await createSut(configuration =>
        configuration.withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            signals.push(ctx.signal!)
            await (signals.length === 1 ? first.wait() : never())
          })
        )
      )
      await beginHandling(sut)
      const stopping = sut.stop()
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS - 1_000)
      expect(signals[0].aborted).toEqual(true)
      first.open()
      await jest.advanceTimersByTimeAsync(100)
      await stopping

      await beginHandling(sut)
      expect(signals[1].aborted).toEqual(false)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS,
        -3
      )
    })
  })

  describe('when the time is nearly up', () => {
    it('should tell the handlers, once and not before', async () => {
      let signal: AbortSignal | undefined
      const sut = await createSut(configuration =>
        configuration.withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            signal = ctx.signal
            await never()
          })
        )
      )
      await beginHandling(sut)
      void sut.stop()
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS - ENDING_MS - 1)
      expect(signal!.aborted).toEqual(false)
      await jest.advanceTimersByTimeAsync(1)
      expect(signal!.reason).toBeInstanceOf(BusShuttingDown)
    })

    it('should tell the handlers of a message that is only read then too', async () => {
      const reading = createGate()
      let signal: AbortSignal | undefined
      const sut = await createSut(configuration =>
        configuration.withHandler(
          handlerFor(TestCommand, (_message, _attributes, ctx) => {
            signal = ctx.signal
          })
        )
      )
      const read = queue.readNextMessage.bind(queue)
      queue.readNextMessage = async () => {
        await reading.wait()
        return read()
      }
      await beginHandling(sut)
      const stopping = sut.stop()
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS - ENDING_MS)
      reading.open()
      await jest.advanceTimersByTimeAsync(100)
      await stopping
      expect(signal!.reason).toBeInstanceOf(BusShuttingDown)
    })
  })

  describe('when a handler fails after it was told that the bus is shutting down', () => {
    const settled: [string, number][] = []
    let policyCalls: number

    const failOnShutdown = async (
      onAborted: (ctx: { failMessage: () => Promise<void> }) => Promise<void>,
      canSetAside: boolean
    ) => {
      settled.length = 0
      policyCalls = 0
      const sut = await createSut(configuration =>
        configuration
          .withRecoverability(() => {
            policyCalls++
            return { action: 'deadLetter' }
          })
          .withHandler(
            handlerFor(TestCommand, async (_message, _attributes, ctx) => {
              await new Promise(resolve =>
                ctx.signal!.addEventListener('abort', resolve)
              )
              await onAborted(ctx)
              throw new Error('interrupted')
            })
          )
      )
      const returnMessage = queue.returnMessage.bind(queue)
      Object.assign(queue, {
        returnMessage: async (...args: Parameters<typeof returnMessage>) => {
          settled.push(['returned', args[1]])
          await returnMessage(...args)
        },
        ...(canSetAside && {
          setAside: async (
            _message: TransportMessage<unknown>,
            delay: number
          ) => {
            settled.push(['set aside', delay])
          }
        })
      })
      await beginHandling(sut)
      await timeOf(async () => sut.dispose())
    }

    it('should put it back without counting an attempt, where the transport can', async () => {
      await failOnShutdown(async () => undefined, true)
      expect(settled).toEqual([['set aside', 0]])
      expect(policyCalls).toEqual(0)
    })

    it('should return it at once where the transport cannot', async () => {
      await failOnShutdown(async () => undefined, false)
      expect(settled).toEqual([['returned', 0]])
      expect(policyCalls).toEqual(0)
    })

    it('should log it as a warning', async () => {
      await failOnShutdown(async () => undefined, true)
      const [log] = logger.holding('unsuccessfully handled')
      expect(log).toMatch(/^warn/)
    })

    it('should still dead-letter it if the handler asked for that', async () => {
      await failOnShutdown(async ctx => ctx.failMessage(), true)
      expect(settled).toEqual([])
      expect(queue.deadLetterQueueDepth).toEqual(1)
    })
  })

  describe('when a handler ends after dispose() gave up on it, with a persistence that another bus still uses', () => {
    let persistence: InMemoryPersistence
    let saves: number
    let published: number
    let deleted: number

    const handleLate = async (stopOnly: boolean) => {
      saves = 0
      published = 0
      deleted = 0
      persistence = new InMemoryPersistence()
      const save = persistence.saveWorkflowState.bind(persistence)
      persistence.saveWorkflowState = async state => {
        saves++
        return save(state)
      }
      const other = Bus.configure()
        .withLogger(new RecordingLogger().factory)
        .withPersistence(persistence)
        .asSendOnly()
        .build()
      await other.initialize()

      const handler = createGate()
      const sut = await createSut(configuration =>
        configuration.withPersistence(persistence).withWorkflow(
          defineWorkflow(TestWorkflowState).startedBy(
            TestCommand,
            async (_message, _state, ctx) => {
              await handler.wait()
              await ctx.publish(new TestEvent())
              return { property1: 'late' }
            }
          )
        )
      )
      queue.publish = async () => {
        published++
      }
      queue.settling = async () => {
        deleted++
      }
      await beginHandling(sut)
      await timeOf(async () => (stopOnly ? sut.stop() : sut.dispose()))
      handler.open()
      await jest.advanceTimersByTimeAsync(1_000)
      await other.dispose()
      return sut
    }

    it('should save and send nothing, and leave its message to be delivered again', async () => {
      await handleLate(false)
      expect({ saves, published, deleted }).toEqual({
        saves: 0,
        published: 0,
        deleted: 0
      })
    })

    it('should keep its work if the bus was only stopped', async () => {
      const sut = await handleLate(true)
      expect({ saves, published, deleted }).toEqual({
        saves: 1,
        published: 1,
        deleted: 1
      })
      await timeOf(async () => sut.dispose())
    })
  })

  describe('when middleware catches the error of a handler that ends after dispose() gave up on it', () => {
    it('should still leave its message to be delivered again', async () => {
      const handler = createGate()
      let deleted = 0
      let caught: unknown
      const sut = await createSut(configuration =>
        withHandler(handler.wait)(configuration).withMiddleware({
          incoming: async (_context, next) => {
            caught = await errorOf(next())
          }
        })
      )
      queue.settling = async () => {
        deleted++
      }
      await beginHandling(sut)
      await timeOf(async () => sut.dispose())
      handler.open()
      await jest.advanceTimersByTimeAsync(100)
      expect(caught).toBeInstanceOf(ShutdownTimeoutPassed)
      expect(deleted).toEqual(0)
    })
  })

  describe('when a message from a receiver fails after its handler was told that the bus is shutting down', () => {
    it('should report it to the host, which holds the message', async () => {
      let numSetAside = 0
      const sut = await createSut(configuration =>
        configuration
          .withHandler(
            handlerFor(TestCommand, async (_message, _attributes, ctx) => {
              await new Promise(resolve =>
                ctx.signal!.addEventListener('abort', resolve)
              )
              throw new Error('interrupted')
            })
          )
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
      Object.assign(queue, { setAside: async () => numSetAside++ })
      const received = errorOf(sut.receive({}))
      await timeOf(async () => sut.dispose())
      expect(String(await received)).toContain('interrupted')
      expect(numSetAside).toEqual(0)
    })
  })

  describe('when what a handler did is being kept as the time ends', () => {
    it('should still settle its message, so that it is not handled again', async () => {
      const publishing = createGate()
      let deleted = 0
      const sut = await createSut(configuration =>
        configuration.withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            await ctx.publish(new TestEvent())
          })
        )
      )
      queue.publish = publishing.wait
      queue.settling = async () => {
        deleted++
      }
      await beginHandling(sut)
      await timeOf(async () => sut.dispose())
      expect(deleted).toEqual(0)
      publishing.open()
      await jest.advanceTimersByTimeAsync(100)
      expect(deleted).toEqual(1)
    })
  })

  describe('when the work of a transaction() ends after dispose() gave up on it', () => {
    it('should reject, and commit nothing', async () => {
      const persistence = new InMemoryPersistence()
      let commits = 0
      const begin = persistence.beginTransaction.bind(persistence)
      persistence.beginTransaction = async () => {
        const transaction = await begin()
        const commit = transaction.commit.bind(transaction)
        transaction.commit = async () => {
          commits++
          await commit()
        }
        return transaction
      }
      const sut = await createSut(configuration =>
        configuration.withPersistence(persistence).withOutbox()
      )
      const work = createGate()
      const transaction = errorOf(sut.transaction(work.wait))
      await timeOf(async () => sut.dispose())
      work.open()
      expect(await transaction).toBeInstanceOf(ShutdownTimeoutPassed)
      expect(commits).toEqual(0)
    })
  })

  describe('when a transaction() is being committed as the time ends', () => {
    /**
     * Creates a bus whose commits are kept, and then answered as given
     */
    const createCommitting = async (answer: () => Promise<void>) => {
      const persistence = new InMemoryPersistence()
      const begin = persistence.beginTransaction.bind(persistence)
      persistence.beginTransaction = async () => {
        const transaction = await begin()
        const commit = transaction.commit.bind(transaction)
        transaction.commit = async () => {
          await commit()
          await answer()
        }
        return transaction
      }
      return createSut(configuration =>
        configuration.withPersistence(persistence).withOutbox()
      )
    }

    it('should say that it may have been kept, if its connection is closed', async () => {
      const connection = createGate()
      const lost = new Error('Connection terminated unexpectedly')
      const sut = await createCommitting(async () => {
        await connection.wait()
        throw lost
      })
      const transaction = errorOf(sut.transaction(async () => undefined))
      queue.next.dispose = async () => connection.open()
      await timeOf(async () => sut.dispose())
      const error = await transaction
      expect(error).toBeInstanceOf(TransactionOutcomeUnknown)
      expect(error).toMatchObject({ cause: lost })
    })

    it('should say so too if it began after stop(), and is not answered', async () => {
      const sut = await createCommitting(never)
      await sut.stop()
      const transaction = errorOf(sut.transaction(async () => undefined))
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS)
      expect(await transaction).toBeInstanceOf(TransactionOutcomeUnknown)
      await timeOf(async () => sut.dispose())
    })

    it('should reject with the error of the persistence if that rolled it back', async () => {
      const connection = createGate()
      const rolledBack = new TransactionRolledBack(
        TransactionRollbackReason.AbortedByDatabase,
        'TestPersistence'
      )
      const sut = await createCommitting(async () => {
        await connection.wait()
        throw rolledBack
      })
      const transaction = errorOf(sut.transaction(async () => undefined))
      queue.next.dispose = async () => connection.open()
      await timeOf(async () => sut.dispose())
      expect(await transaction).toBe(rolledBack)
    })
  })

  describe('when dispose() has given up on a handler', () => {
    it('should renew its message no more', async () => {
      const renewals: number[] = []
      const sut = await createSut(withHandler(never))
      Object.assign(queue, {
        leaseMs: 300,
        renewLease: async () => {
          renewals.push(performance.now())
          return true
        }
      })
      await beginHandling(sut)
      await timeOf(async () => sut.dispose())
      const { length } = renewals
      expect(length).toBeGreaterThan(50)
      await jest.advanceTimersByTimeAsync(10_000)
      expect(renewals).toHaveLength(length)
    })
  })

  describe('when the broker does not answer', () => {
    it('should give it 25 seconds for stop() and dispose() together', async () => {
      const sut = await createSut(configuration => configuration, 120_000)
      await sut.start()
      queue.next.stop = never
      expect(await timeOf(async () => sut.stop())).toBeCloseTo(BROKER_MS, -3)
      expect(await timeOf(async () => sut.dispose())).toBeLessThanOrEqual(100)
    })

    it('should give it 25 seconds again if it answered in between', async () => {
      const sut = await createSut(configuration => configuration, 120_000)
      await sut.start()
      await timeOf(async () => sut.stop())
      await jest.advanceTimersByTimeAsync(BROKER_MS)
      let abortedAfter: number | undefined
      queue.dispose = async options => {
        const calledAt = performance.now()
        options!.signal.addEventListener('abort', () => {
          abortedAfter = performance.now() - calledAt
        })
        return never()
      }
      await timeOf(async () => sut.dispose())
      expect(abortedAfter).toBeCloseTo(BROKER_MS, -3)
    })

    it('should give each of them 25 seconds without the setting, as before there was one', async () => {
      const sut = await createSut(configuration => configuration, 0)
      await sut.start()
      queue.next.stop = never
      expect(await timeOf(async () => sut.stop())).toBeCloseTo(BROKER_MS, -3)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(BROKER_MS, -3)
    })
  })

  describe('when a transport still waits after it was told to stop', () => {
    it('should leave it behind shortly after the time is up', async () => {
      const sut = await createSut(configuration => configuration)
      queue.next.dispose = never
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS + 500,
        -2
      )
      expect(logger.holding("didn't close in the time")).toHaveLength(1)
    })

    it('should wait for it without the setting, as before there was one', async () => {
      const sut = await createSut(configuration => configuration, 0)
      const closing = createGate()
      queue.next.dispose = closing.wait
      const signals: AbortSignal[] = []
      const dispose = queue.dispose.bind(queue)
      queue.dispose = async (options: DisposeOptions) => {
        signals.push(options.signal)
        await dispose(options)
      }
      let isDisposed = false
      const disposing = sut.dispose().then(() => (isDisposed = true))
      await jest.advanceTimersByTimeAsync(10 * BROKER_MS)
      expect(signals[0].aborted).toEqual(true)
      expect(isDisposed).toEqual(false)
      closing.open()
      await jest.advanceTimersByTimeAsync(100)
      await disposing
    })
  })

  describe('when the database does not answer what the application does after stop()', () => {
    let persistence: InMemoryPersistence
    let sut: BusInstance

    beforeEach(async () => {
      persistence = new InMemoryPersistence()
      sut = await createSut(configuration =>
        configuration.withPersistence(persistence).withOutbox()
      )
      // It was never started, so there's nothing to stop
      await sut.stop()
    })

    afterEach(async () => timeOf(async () => sut.dispose()))

    it('should reject a delayed send once the time is up', async () => {
      persistence.storeOutgoingMessages = neverAnswer
      let error: unknown
      const took = await timeOf(async () => {
        error = await errorOf(
          sut.send(new TestCommand(), { deliverAfter: 60_000 })
        )
      })
      expect(error).toBeInstanceOf(SendTimedOutAtShutdown)
      expect(took).toBeCloseTo(TIMEOUT_MS, -3)
    })

    it('should reject a transaction() once the time is up, and keep nothing of it', async () => {
      const begin = persistence.beginTransaction.bind(persistence)
      const answer = createGate()
      let transaction: Awaited<ReturnType<typeof begin>> | undefined
      const ended: string[] = []
      persistence.beginTransaction = async () => {
        await answer.wait()
        transaction = await begin()
        for (const end of ['commit', 'rollback'] as const) {
          const original = transaction[end].bind(transaction)
          transaction[end] = async () => {
            ended.push(end)
            await original()
          }
        }
        return transaction
      }
      let error: unknown
      let hasWorkBegun = false
      const took = await timeOf(async () => {
        error = await errorOf(
          sut.transaction(async () => {
            hasWorkBegun = true
          })
        )
      })
      expect(error).toBeInstanceOf(ShutdownTimeoutPassed)
      expect(String(error)).not.toContain('disposed')
      expect(took).toBeCloseTo(TIMEOUT_MS, -3)
      answer.open()
      await jest.advanceTimersByTimeAsync(100)
      expect(ended).toEqual(['rollback'])
      // The caller was told that nothing is kept, so it may run the work again
      expect(hasWorkBegun).toEqual(false)
    })
  })

  describe('when a message is sent outside a handler, once the bus was told to stop', () => {
    it('should reject once the time is up, and have dispose() take none of its own', async () => {
      const sut = await createSut(configuration => configuration)
      await sut.start()
      await timeOf(async () => sut.stop())
      queue.send = never
      const took = await timeOf(async () => {
        for (let sends = 0; sends < 5; sends++) {
          expect(await errorOf(sut.send(new TestCommand()))).toBeInstanceOf(
            SendTimedOutAtShutdown
          )
        }
        await sut.dispose()
      })
      expect(took).toBeGreaterThanOrEqual(TIMEOUT_MS)
      expect(took).toBeLessThanOrEqual(TIMEOUT_MS + 1_500)
    })

    it('should send again once the broker is back after a long outage', async () => {
      const sut = await createSut(configuration => configuration)
      await sut.start()
      await timeOf(async () => sut.stop())
      const send = queue.send.bind(queue)
      queue.send = never
      await timeOf(async () => errorOf(sut.send(new TestCommand())))
      await timeOf(async () => errorOf(sut.send(new TestCommand())))
      queue.send = async (...args) => {
        await new Promise(resolve => setTimeout(resolve, 5))
        await send(...args)
      }
      await jest.advanceTimersByTimeAsync(TIMEOUT_MS)
      expect(
        await timeOf(async () => sut.send(new TestCommand()))
      ).toBeLessThanOrEqual(100)
      await timeOf(async () => sut.dispose())
    })

    it('should wait for the broker without the setting, since nothing sends it again', async () => {
      const sut = await createSut(configuration => configuration, 0)
      await sut.start()
      await timeOf(async () => sut.stop())
      const sending = createGate()
      queue.send = sending.wait
      let isSent = false
      const sent = sut.send(new TestCommand()).then(() => (isSent = true))
      await jest.advanceTimersByTimeAsync(10 * BROKER_MS)
      expect(isSent).toEqual(false)
      sending.open()
      await sent
      await timeOf(async () => sut.dispose())
    })
  })

  describe('when a stored message is refused, and the store does not answer that', () => {
    it('should give up on recording it in the time that the bus has', async () => {
      const persistence = new InMemoryPersistence()
      const recorded: string[][] = []
      persistence.recordRefusedOutgoingMessages = async refused => {
        recorded.push(refused.map(({ id }) => id))
        return neverAnswer()
      }
      const sut = await createSut(configuration =>
        configuration
          .withPersistence(persistence)
          .withDelayedDelivery({ parkAfterRefusals: 1 })
      )
      queue.send = async () => {
        throw new MessageNotSendable('test', 'LifecycleQueue', 'too large')
      }
      await persistence.storeOutgoingMessages([
        createStoredMessage('first', new TestCommand())
      ])
      await sut.start()
      await jest.advanceTimersByTimeAsync(100)
      expect(await timeOf(async () => sut.dispose())).toBeCloseTo(
        TIMEOUT_MS,
        -3
      )
      expect(recorded).toEqual([['first']])
    })
  })
})
