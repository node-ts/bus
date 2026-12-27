import { IMock, It, Mock, Times } from 'typemoq'
import { Logger } from '../logger'
import { TestCommand } from '../test/test-command'
import {
  EndpointNotFound,
  MessageNotSendable,
  ReturnAddressInvalid
} from '../transport/error'
import { CoreDependencies, sleep } from '../util'
import { InMemoryPersistence, Persistence } from '../workflow/persistence'
import { ClaimOutgoingMessagesOptions } from './claim-outgoing-messages-options'
import { OutgoingMessage } from './outgoing-message'
import { OutgoingMessageClaim } from './outgoing-message-claim'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  isOutgoingMessageStore,
  OutgoingMessageDispatcherOptions,
  OutgoingMessageStore
} from './outgoing-message-dispatcher'
import {
  createDispatcher,
  TestDispatcher,
  TestDispatcherOptions
} from './test/create-dispatcher'

interface Sender {
  send(outgoingMessage: OutgoingMessage): Promise<void>
}

const outgoingMessage = (id: string, dueAt = new Date()): OutgoingMessage => ({
  id,
  kind: 'send',
  message: { ...new TestCommand() },
  attributes: { messageId: id, attributes: {}, stickyAttributes: {} },
  headers: {},
  dueAt
})

const reply = (id: string, dueAt = new Date()): OutgoingMessage => ({
  ...outgoingMessage(id, dueAt),
  kind: 'reply',
  destination: 'requester-queue'
})

/**
 * An in-memory persistence that records what it holds, the replies claimed from it, and any messages released to it
 */
class RecordingPersistence extends InMemoryPersistence {
  readonly released: string[] = []
  readonly claimedReplies: string[] = []
  private readonly stored = new Set<string>()

  constructor() {
    super()
    this.prepare({
      loggerFactory: () => Mock.ofType<Logger>().object
    } as unknown as CoreDependencies)
  }

  async storeOutgoingMessages(messages: OutgoingMessage[]): Promise<string[]> {
    messages.forEach(({ id }) => this.stored.add(id))
    return super.storeOutgoingMessages(messages)
  }

  async deleteOutgoingMessages(ids: string[]): Promise<void> {
    await super.deleteOutgoingMessages(ids)
    ids.forEach(id => this.stored.delete(id))
  }

  async claimDueOutgoingMessages(
    options: ClaimOutgoingMessagesOptions
  ): Promise<OutgoingMessage[]> {
    const claimed = await super.claimDueOutgoingMessages(options)
    if (options.replies) {
      this.claimedReplies.push(...claimed.map(({ id }) => id))
    }
    return claimed
  }

  async releaseOutgoingMessages(claims: OutgoingMessageClaim[]): Promise<void> {
    this.released.push(...claims.map(({ id }) => id))
    await super.releaseOutgoingMessages(claims)
  }

  storedIds(): string[] {
    return [...this.stored]
  }
}

/**
 * Stops dispatchers on the fake clock, giving sends that hang the time to be given up on
 */
const stopOnFakeClock = async (
  ...dispatchers: TestDispatcher[]
): Promise<void> => {
  const stopped = Promise.all(dispatchers.map(async d => d.stop()))
  await jest.advanceTimersByTimeAsync(30_000)
  await stopped
}

const END_OF_TIME = new Date(8_640_000_000_000_000)

const never = new Promise<void>(() => undefined)

const until = async (condition: () => boolean, timeoutMs = 5_000) => {
  const started = Date.now()
  while (!condition()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('Timed out waiting for the condition')
    }
    await sleep(5)
  }
}

const preparedInMemoryPersistence = () => {
  const persistence = new InMemoryPersistence()
  persistence.prepare({
    loggerFactory: () => Mock.ofType<Logger>().object
  } as unknown as CoreDependencies)
  return persistence
}

describe('OutgoingMessageDispatcher', () => {
  let sut: TestDispatcher
  let store: IMock<OutgoingMessageStore>
  let sender: IMock<Sender>
  let logger: IMock<Logger>
  let claimLimits: number[]

  const createSut = (
    options: Partial<OutgoingMessageDispatcherOptions> = {},
    periodicTask?: TestDispatcherOptions['periodicTask'],
    replies = false
  ) => {
    store = Mock.ofType<OutgoingMessageStore>()
    sender = Mock.ofType<Sender>()
    logger = Mock.ofType<Logger>()
    sut = createDispatcher({
      store: store.object,
      send: async message => sender.object.send(message),
      logger: logger.object,
      replies,
      options,
      periodicTask
    })
  }

  /**
   * Has the store return each batch in turn from successive claims, and nothing after that
   */
  const claims = (...batches: OutgoingMessage[][]) => {
    let claim = 0
    claimLimits = []
    store
      .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
      .returns(async ({ limit }) => {
        claimLimits.push(limit)
        return batches[claim++] ?? []
      })
  }

  const wasSent = (message: OutgoingMessage) => {
    try {
      sender.verify(async s => s.send(message), Times.once())
      return true
    } catch {
      return false
    }
  }

  describe('when due messages are claimed', () => {
    const first = outgoingMessage('first')
    const second = outgoingMessage('second')

    beforeAll(async () => {
      createSut()
      claims([first, second])
      await sut.dispatchDueMessages()
    })

    it('should claim them with a lease', () => {
      const { claimLimit, leaseMs, maxLeaseMs } =
        DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
      store.verify(
        async s =>
          s.claimDueOutgoingMessages(
            It.isValue({
              replies: false,
              limit: claimLimit,
              leaseMs,
              maxLeaseMs
            })
          ),
        Times.once()
      )
    })

    it('should send each of them', () => {
      sender.verify(async s => s.send(first), Times.once())
      sender.verify(async s => s.send(second), Times.once())
    })

    it('should delete each one as soon as it is sent', () => {
      store.verify(
        async s => s.deleteOutgoingMessages(It.isValue(['first'])),
        Times.once()
      )
      store.verify(
        async s => s.deleteOutgoingMessages(It.isValue(['second'])),
        Times.once()
      )
    })
  })

  describe('when one message fails to send and the next is sent', () => {
    const rejected = outgoingMessage('rejected')
    const others = Array.from({ length: 14 }, (_, i) =>
      outgoingMessage(`other-${i}`)
    )

    beforeAll(async () => {
      createSut()
      claims([rejected, ...others])
      sender
        .setup(async s => s.send(rejected))
        .returns(async () => Promise.reject(new Error('message too large')))
      await sut.dispatchDueMessages()
    })

    it('should not pause sending', () => {
      expect(sut.paused).toEqual(false)
    })

    it('should send every other message', () => {
      others.forEach(message => expect(wasSent(message)).toEqual(true))
    })

    it('should keep the message that failed', () => {
      store.verify(
        async s => s.deleteOutgoingMessages(It.isValue(['rejected'])),
        Times.never()
      )
    })

    it('should warn about the message that failed', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(message => message.startsWith('Failed to send')),
            It.isObjectWith({ messageId: 'rejected' })
          ),
        Times.once()
      )
    })
  })

  describe('when two messages fail to send in a row', () => {
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const others = Array.from({ length: 13 }, (_, i) =>
      outgoingMessage(`other-${i}`)
    )
    let sendCount = 0

    beforeAll(async () => {
      // Ten sends start at once. The failing ones fail first, so none of the others start after them.
      createSut()
      claims([...failing, ...others], [outgoingMessage('next-batch')])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          sendCount++
          if (message.id.startsWith('failing')) {
            throw new Error('broker is unreachable')
          }
          await sleep(50)
        })
      await sut.dispatchDueMessages()
    })

    it('should pause sending', () => {
      expect(sut.paused).toEqual(true)
    })

    it('should not start any more sends', () => {
      expect(sendCount).toEqual(10)
    })

    it('should release the messages it did not try', () => {
      store.verify(
        async s =>
          s.releaseOutgoingMessages(
            It.isValue(
              others.slice(8).map(message => ({ id: message.id, attempts: 1 }))
            )
          ),
        Times.once()
      )
    })

    it('should not claim any more messages', () => {
      expect(claimLimits).toHaveLength(1)
    })

    it('should not delete the messages that failed', () => {
      store.verify(
        async s =>
          s.deleteOutgoingMessages(
            It.is<string[]>(ids => ids[0].startsWith('failing'))
          ),
        Times.never()
      )
    })

    it('should warn once that it paused, with the error', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(message => message.startsWith('Paused')),
            It.is<{ error: { message: string } }>(
              context => context.error.message === 'broker is unreachable'
            )
          ),
        Times.once()
      )
    })
  })

  describe('when sending pauses before it tries a message that failed before', () => {
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const slow = Array.from({ length: 8 }, (_, i) =>
      outgoingMessage(`slow-${i}`)
    )
    const retried = { ...outgoingMessage('retried'), attempts: 3 }

    beforeAll(async () => {
      // Ten sends start at once, so the retried message is still waiting when the failing ones pause sending
      createSut()
      claims([...failing, ...slow, retried])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id.startsWith('failing')) {
            throw new Error('broker is unreachable')
          }
          await sleep(50)
        })
      await sut.dispatchDueMessages()
    })

    it('should release it with the attempts its claim counted, since the store ignores any other', () => {
      store.verify(
        async s =>
          s.releaseOutgoingMessages(
            It.isValue([{ id: 'retried', attempts: 3 }])
          ),
        Times.once()
      )
    })
  })

  describe('when the same message fails again', () => {
    const rejected = outgoingMessage('rejected')

    beforeAll(async () => {
      createSut()
      claims([rejected], [rejected])
      sender
        .setup(async s => s.send(rejected))
        .returns(async () => Promise.reject(new Error('message too large')))
      await sut.dispatchDueMessages()
      await sut.dispatchDueMessages()
    })

    it('should not pause sending', () => {
      expect(sut.paused).toEqual(false)
    })
  })

  describe('when sends hang', () => {
    const hanging = [outgoingMessage('hanging-1'), outgoingMessage('hanging-2')]

    beforeAll(async () => {
      createSut({ sendTimeoutMs: 50 })
      claims(hanging)
      sender.setup(async s => s.send(It.isAny())).returns(async () => never)
      await sut.dispatchDueMessages()
    })

    it('should give up on them after the send timeout and pause sending', () => {
      expect(sut.paused).toEqual(true)
      store.verify(
        async s => s.deleteOutgoingMessages(It.isAny()),
        Times.never()
      )
    })
  })

  describe('when it sends with a send timeout of its own', () => {
    const sendTimeoutMs = 100
    const timeouts = new Map<string, number>()

    beforeAll(async () => {
      const persistence = preparedInMemoryPersistence()
      await persistence.storeOutgoingMessages([
        outgoingMessage('failing-1', new Date(1)),
        outgoingMessage('failing-2', new Date(2))
      ])
      sut = createDispatcher({
        store: persistence,
        send: async ({ id }, timeoutMs) => {
          timeouts.set(id, timeoutMs)
          if (id !== 'probe') {
            throw new Error('broker is unreachable')
          }
        },
        options: { sendTimeoutMs, pauseMs: 10 }
      })
      sut.start()
      // Both fail, which pauses sending, so the next message is sent as a probe
      await until(() => sut.paused)
      await persistence.storeOutgoingMessages([outgoingMessage('probe')])
      await until(() => timeouts.has('probe'))
    })

    afterAll(async () => sut.stop())

    it('should pass it to the sender', () => {
      expect(timeouts.get('failing-1')).toEqual(sendTimeoutMs)
      expect(timeouts.get('failing-2')).toEqual(sendTimeoutMs)
    })

    it('should pass it to the sender for a probe', () => {
      expect(timeouts.get('probe')).toEqual(sendTimeoutMs)
    })
  })

  describe('when it is stopped after a send timed out', () => {
    const slow = outgoingMessage('slow')
    let finishSend: () => void
    let stoppedWhileSendPending: boolean
    let stoppedAfterSendFinished: boolean

    beforeAll(async () => {
      createSut({ sendTimeoutMs: 100 })
      claims([slow])
      // The send only finishes when the test releases it, so nothing here depends on how long anything takes
      const sendFinished = new Promise<void>(resolve => {
        finishSend = resolve
      })
      sender.setup(async s => s.send(slow)).returns(async () => sendFinished)
      sut.start()
      await until(() => {
        try {
          logger.verify(
            l =>
              l.warn(It.isAnyString(), It.isObjectWith({ messageId: 'slow' })),
            Times.once()
          )
          return true
        } catch {
          return false
        }
      })
      let stopped = false
      const stopping = sut.stop().then(() => {
        stopped = true
      })
      await new Promise(resolve => setImmediate(resolve))
      stoppedWhileSendPending = stopped
      finishSend()
      // Give stop() a turn to notice the send finished; the sendTimeoutMs cap is what it must not wait for
      await new Promise(resolve => setImmediate(resolve))
      stoppedAfterSendFinished = stopped
      await stopping
    })

    it('should wait for the send that timed out to finish', () => {
      expect(stoppedWhileSendPending).toEqual(false)
      expect(stoppedAfterSendFinished).toEqual(true)
    })
  })

  describe.each([
    ['a scheduled message', false],
    ['a reply', true]
  ])('when %s is sent after its send timed out', (_name, replies) => {
    const { leaseMs, sendTimeoutMs } =
      DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
    const slow = replies ? reply('slow') : outgoingMessage('slow')

    /**
     * Starts a dispatcher on the fake clock whose sends each succeed a second after they time out
     */
    const startSlowSut = async () => {
      const persistence = new RecordingPersistence()
      let sends = 0
      logger = Mock.ofType<Logger>()
      sut = createDispatcher({
        store: persistence,
        send: async () => {
          sends++
          await sleep(sendTimeoutMs + 1_000)
        },
        logger: logger.object,
        replies
      })
      await persistence.storeOutgoingMessages([slow])
      return { persistence, sendCount: () => sends }
    }

    beforeAll(() => {
      jest.useFakeTimers()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    describe('and the store can be reached', () => {
      let storedOnceTimedOut: string[]
      let storedOnceSent: string[]
      let sends: number

      beforeAll(async () => {
        const { persistence, sendCount } = await startSlowSut()
        sut.start()
        await jest.advanceTimersByTimeAsync(sendTimeoutMs + 500)
        storedOnceTimedOut = persistence.storedIds()
        await jest.advanceTimersByTimeAsync(1_000)
        storedOnceSent = persistence.storedIds()
        await jest.advanceTimersByTimeAsync(2 * leaseMs)
        sends = sendCount()
        await stopOnFakeClock(sut)
      })

      it('should keep it until it is sent, then delete it', () => {
        expect(storedOnceTimedOut).toEqual(['slow'])
        expect(storedOnceSent).toEqual([])
      })

      it('should not send it again', () => {
        expect(sends).toEqual(1)
      })
    })

    describe('and the dispatcher is stopped before it is sent', () => {
      let storedOnceStopped: string[]

      beforeAll(async () => {
        const { persistence } = await startSlowSut()
        const deleteMessages =
          persistence.deleteOutgoingMessages.bind(persistence)
        persistence.deleteOutgoingMessages = async ids => {
          await sleep(100)
          await deleteMessages(ids)
        }
        sut.start()
        await jest.advanceTimersByTimeAsync(sendTimeoutMs + 500)
        const stopping = sut.stop().then(() => persistence.storedIds())
        await jest.advanceTimersByTimeAsync(sendTimeoutMs)
        storedOnceStopped = await stopping
      })

      it('should wait for it to be sent and deleted', () => {
        expect(storedOnceStopped).toEqual([])
      })
    })

    describe('and deleting it fails, such as when the persistence was disposed', () => {
      let isStoppedAfterwards = false

      beforeAll(async () => {
        const { persistence } = await startSlowSut()
        persistence.deleteOutgoingMessages = async () => {
          throw new Error('Persistence is disposed')
        }
        sut.start()
        await jest.advanceTimersByTimeAsync(sendTimeoutMs + 2_000)
        await stopOnFakeClock(sut)
        isStoppedAfterwards = true
      })

      it('should only log it', () => {
        logger.verify(
          l =>
            l.error(It.isAnyString(), It.isObjectWith({ messageId: 'slow' })),
          Times.once()
        )
        expect(isStoppedAfterwards).toEqual(true)
      })
    })
  })

  describe('when sending is paused and the probe succeeds', () => {
    const pauseMs = 50
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const probe = outgoingMessage('probe')
    const resumed = [outgoingMessage('resumed-1'), outgoingMessage('resumed-2')]
    let failedAt: number
    let probedAt: number

    beforeAll(async () => {
      createSut({ pauseMs })
      claims(failing, [probe], resumed)
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id.startsWith('failing')) {
            failedAt = Date.now()
            throw new Error('broker is unreachable')
          }
          if (message.id === 'probe') {
            probedAt = Date.now()
          }
        })
      sut.start()
      await until(() => resumed.every(wasSent))
      await sut.stop()
    })

    it('should wait for the pause before probing', () => {
      expect(probedAt - failedAt).toBeGreaterThanOrEqual(pauseMs - 5)
    })

    it('should probe with a single message', () => {
      expect(claimLimits[1]).toEqual(1)
    })

    it('should resume sending, and log that it did', () => {
      expect(sut.paused).toEqual(false)
      logger.verify(
        l => l.info('Resumed sending scheduled messages', It.isAny()),
        Times.once()
      )
    })

    it('should send the next batch', () => {
      expect(claimLimits[2]).toEqual(
        DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS.claimLimit
      )
      resumed.forEach(message => expect(wasSent(message)).toEqual(true))
    })
  })

  describe('when one message fails to send after sending resumed', () => {
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const probe = outgoingMessage('probe')
    const rejected = outgoingMessage('rejected')
    let pausedByOutage: boolean

    beforeAll(async () => {
      createSut()
      claims(failing, [probe], [rejected])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id !== 'probe') {
            throw new Error('rejected')
          }
        })
      await sut.dispatchDueMessages()
      pausedByOutage = sut.paused
      await sut.dispatchDueMessages()
    })

    it('should not pause again, since only one message has failed since', () => {
      expect(pausedByOutage).toEqual(true)
      expect(wasSent(rejected)).toEqual(true)
      expect(sut.paused).toEqual(false)
    })
  })

  describe('when sending is paused and the probe finds a message the broker rejects', () => {
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const rejected = outgoingMessage('rejected')
    const good = outgoingMessage('good')

    beforeAll(async () => {
      createSut({ pauseMs: 20 })
      claims(failing, [rejected], [good])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id !== 'good') {
            throw new Error('rejected')
          }
        })
      sut.start()
      await until(() => wasSent(good))
      await sut.stop()
    })

    it('should try another message straight away, and resume once that is sent', () => {
      expect(claimLimits.slice(1, 3)).toEqual([1, 1])
      expect(sut.paused).toEqual(false)
    })
  })

  describe('when sending is paused and there is nothing to probe with', () => {
    let claimTimes: number[]

    beforeAll(async () => {
      jest.useFakeTimers()
      createSut({ pauseMs: 20, maxPauseMs: 1_000 })
      claimTimes = []
      let claim = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimTimes.push(Date.now())
          return claim++ === 0
            ? [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
            : []
        })
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => Promise.reject(new Error('broker is down')))
      sut.start()
      // On the fake clock, so the gaps are exact: the 20 ms pause plus the wake timer's 1 ms margin. A doubling pause would be 41 ms, then 81 ms
      await jest.advanceTimersByTimeAsync(300)
      await sut.stop()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should not wait any longer between probes', () => {
      expect(claimTimes.length).toBeGreaterThanOrEqual(6)
      const gaps = claimTimes
        .slice(2)
        .map((time, i) => time - claimTimes[i + 1])
      expect(Math.max(...gaps)).toBeLessThanOrEqual(21)
    })
  })

  describe('when probes keep failing', () => {
    let claimTimes: number[]

    beforeAll(async () => {
      jest.useFakeTimers()
      createSut({
        pollIntervalMs: 10,
        pauseMs: 10,
        maxPauseMs: 40,
        errorLogIntervalMs: 60_000
      })
      claimTimes = []
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimTimes.push(Date.now())
          return [outgoingMessage(`message-${claimTimes.length}`)]
        })
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => Promise.reject(new Error('bad credentials')))
      sut.start()
      await jest.advanceTimersByTimeAsync(500)
      await sut.stop()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should wait longer between probes, up to the longest pause', () => {
      expect(claimTimes.length).toBeGreaterThanOrEqual(14)
      const gaps = claimTimes.slice(1).map((time, i) => time - claimTimes[i])
      // On the fake clock the pause doubles from 10 ms and stops at maxPauseMs (40 ms), plus the wake timer's 1 ms margin
      expect(Math.max(...gaps)).toEqual(41)
    })

    it('should only warn about the first failure and the pause, not every failed probe', () => {
      logger.verify(l => l.warn(It.isAnyString(), It.isAny()), Times.exactly(2))
    })

    it('should stay paused without deleting anything', () => {
      expect(sut.paused).toEqual(true)
      store.verify(
        async s => s.deleteOutgoingMessages(It.isAny()),
        Times.never()
      )
    })
  })

  describe('when it is stopped while probing a hanging broker with a backlog of messages that failed before', () => {
    const sendTimeoutMs = 100
    let sends = 0
    let sendsAfterStop: number
    let stopTookMs: number

    beforeAll(async () => {
      createSut({ sendTimeoutMs, pauseMs: 10 })
      let claim = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claim++
          return claim === 1
            ? [outgoingMessage('fresh-1'), outgoingMessage('fresh-2')]
            : [{ ...outgoingMessage(`backlog-${claim}`), attempts: 2 }]
        })
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => {
          sends++
          return never
        })
      sut.start()
      // Paused, and probing the backlog
      await until(() => sut.paused && sends >= 4)
      const sendsAtStop = sends
      const stopping = Date.now()
      await sut.stop()
      stopTookMs = Date.now() - stopping
      sendsAfterStop = sends - sendsAtStop
    })

    it('should stop within a send timeout or two', () => {
      expect(stopTookMs).toBeLessThan(3 * sendTimeoutMs + 100)
    })

    it('should start no more sends', () => {
      expect(sendsAfterStop).toEqual(0)
    })
  })

  describe('when the broker stays down with a backlog of messages that failed before', () => {
    const sendTimes: number[] = []

    beforeAll(async () => {
      createSut({ pollIntervalMs: 10, pauseMs: 10, maxPauseMs: 80 })
      let claim = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async ({ limit }) => {
          claim++
          if (claim === 1) {
            return [outgoingMessage('fresh-1'), outgoingMessage('fresh-2')]
          }
          return Array.from({ length: limit }, (_, i) => ({
            ...outgoingMessage(`backlog-${claim}-${i}`),
            attempts: 2
          }))
        })
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => {
          sendTimes.push(Date.now())
          throw new Error('broker is down')
        })
      sut.start()
      await until(() => sendTimes.length >= 20)
      await sut.stop()
    })

    it('should send no more than a few messages each time it probes', () => {
      // Sends in the same probe are back to back, and probes are a pause apart
      const probes: number[] = [1]
      sendTimes.slice(1).forEach((time, i) => {
        if (time - sendTimes[i] > 5) {
          probes.push(1)
        } else {
          probes[probes.length - 1]++
        }
      })
      expect(Math.max(...probes.slice(1))).toBeLessThanOrEqual(3)
    })

    it('should wait longer between probes', () => {
      const gaps = sendTimes
        .slice(1)
        .map((time, i) => time - sendTimes[i])
        .filter(gap => gap > 5)
      expect(Math.max(...gaps)).toBeGreaterThanOrEqual(70)
    })
  })

  describe('when the store keeps failing', () => {
    let failures = 0

    beforeAll(async () => {
      createSut({ pauseMs: 5, maxPauseMs: 10, errorLogIntervalMs: 60_000 })
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          failures++
          throw new Error('database is down')
        })
      sut.start()
      await until(() => failures >= 5)
      await sut.stop()
    })

    it('should pause sending', () => {
      expect(sut.paused).toEqual(true)
    })

    it('should warn once, then throttle its logs', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(message => message.startsWith('Paused')),
            It.is<{ error: { message: string } }>(
              context => context.error.message === 'database is down'
            )
          ),
        Times.once()
      )
      logger.verify(l => l.warn(It.isAnyString(), It.isAny()), Times.once())
    })
  })

  describe('when too little of the lease is left to send the rest of a batch', () => {
    const batch = Array.from({ length: 12 }, (_, i) =>
      outgoingMessage(`message-${i}`)
    )
    let sendCount = 0

    beforeAll(async () => {
      // Ten messages are sent at once, and each takes longer than the 100ms left to start sending
      createSut({ leaseMs: 300, sendTimeoutMs: 200 })
      claims(batch)
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => {
          sendCount++
          await sleep(150)
        })
      await sut.dispatchDueMessages()
    })

    it('should leave the rest to be claimed again', () => {
      expect(sendCount).toEqual(10)
    })

    it('should not pause sending', () => {
      expect(sut.paused).toEqual(false)
    })
  })

  describe('when it is started and a full batch is claimed', () => {
    const last = outgoingMessage('last')

    beforeAll(async () => {
      createSut({ claimLimit: 2 })
      claims([outgoingMessage('a'), outgoingMessage('b')], [last])
      sut.start()
      await until(() => wasSent(last))
      await sut.stop()
    })

    it('should claim the next batch straight away', () => {
      expect(wasSent(last)).toEqual(true)
    })
  })

  describe('when it is told a message was scheduled before the next poll', () => {
    let claimsBeforeDue: number
    let claimsWhenDue: number

    beforeAll(async () => {
      jest.useFakeTimers()
      createSut()
      let claimCount = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimCount++
          return []
        })
      sut.start()
      // Let the first check run, so the dispatcher waits for the next poll
      await jest.advanceTimersByTimeAsync(50)
      sut.scheduled(new Date(Date.now() + 200))
      await jest.advanceTimersByTimeAsync(199)
      claimsBeforeDue = claimCount
      // The wake timer is set a millisecond late on purpose, in case a timer fires before the clock reaches its time
      await jest.advanceTimersByTimeAsync(2)
      claimsWhenDue = claimCount
      await sut.stop()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should check the store when the message is due, and not before', () => {
      expect(claimsBeforeDue).toEqual(1)
      expect(claimsWhenDue).toEqual(2)
    })
  })

  describe('when it is told a message was scheduled while it checks the store', () => {
    const dueInMs = 200
    let claimsBeforeDue: number
    let claimsWhenDue: number

    beforeAll(async () => {
      jest.useFakeTimers()
      createSut()
      let claimCount = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimCount++
          await sleep(100)
          return []
        })
      sut.start()
      await jest.advanceTimersByTimeAsync(50)
      sut.scheduled(new Date(Date.now() + dueInMs))
      await jest.advanceTimersByTimeAsync(dueInMs - 1)
      claimsBeforeDue = claimCount
      // The wake timer is set a millisecond late on purpose, in case a timer fires before the clock reaches its time
      await jest.advanceTimersByTimeAsync(2)
      claimsWhenDue = claimCount
      await stopOnFakeClock(sut)
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    it('should check it again when the message is due, and not before', () => {
      expect(claimsBeforeDue).toEqual(1)
      expect(claimsWhenDue).toEqual(2)
    })
  })

  describe('when it is stopped', () => {
    let claimsAfterStop: number

    beforeAll(async () => {
      createSut({ pollIntervalMs: 20 })
      let claimCount = 0
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimCount++
          return []
        })
      sut.start()
      await sleep(50)
      await sut.stop()
      const claimsAtStop = claimCount
      await sleep(100)
      claimsAfterStop = claimCount - claimsAtStop
    })

    it('should stop checking the store', () => {
      expect(claimsAfterStop).toEqual(0)
    })
  })

  describe('when it is started with a periodic task', () => {
    const intervalMs = 100
    const jitterMs = 50
    let runsBeforeJitterPassed: number
    let runsAfterJitterPassed: number
    let runsBeforeIntervalPassed: number
    let runsAfterIntervalPassed: number

    beforeAll(async () => {
      // Fake timers and a fixed jitter, so what's asserted doesn't depend on how fast the machine is
      jest.useFakeTimers()
      jest.spyOn(Math, 'random').mockReturnValue(0.5)
      let taskRuns = 0
      createSut(
        { pollIntervalMs: 10 },
        {
          name: 'test task',
          intervalMs,
          jitterMs,
          run: async () => {
            taskRuns++
          }
        }
      )
      claims()
      sut.start()
      await jest.advanceTimersByTimeAsync(jitterMs / 2 - 1)
      runsBeforeJitterPassed = taskRuns
      await jest.advanceTimersByTimeAsync(1)
      runsAfterJitterPassed = taskRuns
      await jest.advanceTimersByTimeAsync(intervalMs - 1)
      runsBeforeIntervalPassed = taskRuns
      await jest.advanceTimersByTimeAsync(1 + jitterMs / 2)
      runsAfterIntervalPassed = taskRuns
      await sut.stop()
    })

    afterAll(() => {
      jest.restoreAllMocks()
      jest.useRealTimers()
    })

    it('should run it within its jitter of starting', () => {
      expect(runsBeforeJitterPassed).toEqual(0)
      expect(runsAfterJitterPassed).toEqual(1)
    })

    it('should run it again once its interval has passed', () => {
      expect(runsBeforeIntervalPassed).toEqual(1)
      expect(runsAfterIntervalPassed).toEqual(2)
    })
  })

  describe('when a periodic task runs for a long time', () => {
    let claimsWhileRunning: number
    let taskSignal: AbortSignal | undefined
    let stopTookMs: number

    beforeAll(async () => {
      let claimCount = 0
      createSut(
        { pollIntervalMs: 10 },
        {
          name: 'test task',
          intervalMs: 60_000,
          jitterMs: 0,
          // Runs until the dispatcher stops, like a cleanup with a large backlog that stops between batches
          run: async signal => {
            taskSignal = signal
            while (!signal.aborted) {
              await sleep(5)
            }
          }
        }
      )
      store
        .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
        .returns(async () => {
          claimCount++
          return []
        })
      sut.start()
      await until(() => taskSignal !== undefined)
      const claimsAtTaskStart = claimCount
      await until(() => claimCount >= claimsAtTaskStart + 3)
      claimsWhileRunning = claimCount - claimsAtTaskStart
      const stoppingAt = Date.now()
      await sut.stop()
      stopTookMs = Date.now() - stoppingAt
    })

    it('should keep checking the store while it runs', () => {
      expect(claimsWhileRunning).toBeGreaterThanOrEqual(3)
    })

    it('should abort it when stopped', () => {
      expect(taskSignal?.aborted).toEqual(true)
    })

    it('should stop without waiting for it to finish on its own', () => {
      expect(stopTookMs).toBeLessThan(500)
    })
  })

  describe('when a periodic task fails', () => {
    const taskError = new Error('Task failed')
    let taskRuns: number

    beforeAll(async () => {
      taskRuns = 0
      createSut(
        { pollIntervalMs: 10 },
        {
          name: 'test task',
          intervalMs: 20,
          jitterMs: 0,
          run: async () => {
            taskRuns++
            throw taskError
          }
        }
      )
      claims()
      sut.start()
      await until(() => taskRuns >= 2)
      await sut.stop()
    })

    it('should log a warning', () => {
      logger.verify(
        l =>
          l.warn(
            It.is<string>(message => message.includes('test task')),
            It.isAny()
          ),
        Times.atLeastOnce()
      )
    })

    it('should run it again', () => {
      expect(taskRuns).toBeGreaterThanOrEqual(2)
    })
  })

  describe('when it is stopped while sending is paused', () => {
    let stopTookMs: number

    beforeAll(async () => {
      createSut({ pauseMs: 10_000 })
      claims([outgoingMessage('failing-1'), outgoingMessage('failing-2')])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async () => Promise.reject(new Error('broker is down')))
      sut.start()
      await until(() => sut.paused)
      const stopping = Date.now()
      await sut.stop()
      stopTookMs = Date.now() - stopping
    })

    it('should stop without waiting for the next probe', () => {
      expect(stopTookMs).toBeLessThan(200)
    })
  })

  describe('when it is stopped while a message is being sent and deleting another fails', () => {
    const slow = outgoingMessage('slow')
    const fast = outgoingMessage('fast')
    let stoppedBeforeSendFinished = false

    beforeAll(async () => {
      createSut()
      claims([slow, fast])
      let finishSend: () => void = () => undefined
      let fastDeleteFailed = false
      sender
        .setup(async s => s.send(slow))
        .returns(
          async () => new Promise<void>(resolve => (finishSend = resolve))
        )
      store
        .setup(async s => s.deleteOutgoingMessages(It.isValue(['fast'])))
        .returns(async () => {
          fastDeleteFailed = true
          throw new Error('database is down')
        })
      sut.start()
      await until(() => fastDeleteFailed)

      let stopped = false
      const stopping = sut.stop().then(() => (stopped = true))
      await sleep(50)
      stoppedBeforeSendFinished = stopped
      finishSend()
      await stopping
    })

    it('should wait for the send that is still in flight', () => {
      expect(stoppedBeforeSendFinished).toEqual(false)
    })

    it('should delete the message once that send finishes', () => {
      store.verify(
        async s => s.deleteOutgoingMessages(It.isValue(['slow'])),
        Times.once()
      )
    })

    it('should only log the failed delete', () => {
      logger.verify(
        l =>
          l.error(
            It.is<string>(message => message.includes('delete')),
            It.isObjectWith({ messageId: 'fast' })
          ),
        Times.once()
      )
      expect(sut.paused).toEqual(false)
    })
  })

  describe('when the transport can not send some messages', () => {
    const errorLogIntervalMs = 60_000
    const notSendable = Array.from({ length: 50 }, (_, i) => `refused-${i}`)
    const rejection = new MessageNotSendable('Test', 'MyTransport', 'too large')
    let persistence: RecordingPersistence
    let errors: { failuresSinceLastLog: number }[]
    let sent: string[]
    let isBrokerDown: boolean

    beforeEach(() => {
      jest.useFakeTimers()
      persistence = new RecordingPersistence()
      logger = Mock.ofType<Logger>()
      errors = []
      sent = []
      isBrokerDown = false
      logger
        .setup(l => l.error(It.isAnyString(), It.isAny()))
        .callback((_message: string, context: (typeof errors)[number]) =>
          errors.push(context)
        )
      sut = createDispatcher({
        store: persistence,
        send: async ({ id }) => {
          if (notSendable.includes(id)) {
            throw rejection
          }
          if (isBrokerDown) {
            throw new Error('ECONNREFUSED')
          }
          sent.push(id)
        },
        logger: logger.object,
        options: { errorLogIntervalMs }
      })
    })

    afterEach(async () => {
      await stopOnFakeClock(sut)
      jest.useRealTimers()
    })

    it('should not pause, send the others, keep them and log them together', async () => {
      await persistence.storeOutgoingMessages(
        [...notSendable, 'good'].map(id => outgoingMessage(id))
      )
      await sut.dispatchDueMessages()

      expect(sut.paused).toEqual(false)
      expect(sent).toEqual(['good'])
      expect(persistence.storedIds()).toEqual(notSendable)
      expect(errors).toHaveLength(1)
    })

    it('should still pause when two others fail in a row', async () => {
      isBrokerDown = true
      await persistence.storeOutgoingMessages(
        ['down-1', ...notSendable.slice(0, 5), 'down-2'].map(id =>
          outgoingMessage(id)
        )
      )
      await sut.dispatchDueMessages()

      expect(sut.paused).toEqual(true)
    })

    it('should not let them hold up a probe once the broker is back', async () => {
      isBrokerDown = true
      await persistence.storeOutgoingMessages(
        ['down-1', 'down-2'].map(id => outgoingMessage(id))
      )
      await sut.dispatchDueMessages()
      expect(sut.paused).toEqual(true)

      isBrokerDown = false
      await persistence.storeOutgoingMessages(
        [...notSendable, 'good'].map(id => outgoingMessage(id))
      )
      await sut.dispatchDueMessages()

      expect(sut.paused).toEqual(false)
      expect(sent).toEqual(['good'])
    })
  })

  describe('when the broker always rejects one message among many', () => {
    const persistence = preparedInMemoryPersistence()
    const deliveredAt = new Map<string, number>()
    let laterDueAt: number
    let pausedAtAnyPoint = false

    beforeAll(async () => {
      const now = Date.now()
      laterDueAt = now + 250
      await persistence.storeOutgoingMessages([
        outgoingMessage('rejected', new Date(now - 1_000)),
        ...Array.from({ length: 50 }, (_, i) =>
          outgoingMessage(`now-${i}`, new Date(now))
        ),
        // Due after the rejected message's lease ends, when it's tried again
        ...Array.from({ length: 20 }, (_, i) =>
          outgoingMessage(`later-${i}`, new Date(laterDueAt))
        )
      ])
      sut = createDispatcher({
        store: persistence,
        send: async message => {
          pausedAtAnyPoint ||= sut.paused
          if (message.id === 'rejected') {
            throw new Error('message too large')
          }
          deliveredAt.set(message.id, Date.now())
        },
        options: {
          pollIntervalMs: 20,
          claimLimit: 10,
          leaseMs: 200,
          maxLeaseMs: 400,
          sendTimeoutMs: 50
        }
      })
      sut.start()
      await until(() => deliveredAt.size === 70)
      await sut.stop()
    })

    it('should never pause sending', () => {
      expect(pausedAtAnyPoint).toEqual(false)
      expect(sut.paused).toEqual(false)
    })

    it('should send the other messages on time', () => {
      const lateness = [...deliveredAt.entries()]
        .filter(([id]) => id.startsWith('later'))
        .map(([, at]) => at - laterDueAt)
      expect(Math.max(...lateness)).toBeLessThan(150)
    })
  })

  describe('when the broker always rejects two messages and another is scheduled', () => {
    const persistence = preparedInMemoryPersistence()
    const pauseMs = 100
    let scheduledDueAt: number
    let sentAt: number | undefined

    beforeAll(async () => {
      const earlier = new Date(Date.now() - 1_000)
      await persistence.storeOutgoingMessages([
        outgoingMessage('rejected-1', earlier),
        outgoingMessage('rejected-2', earlier)
      ])
      let rejections = 0
      sut = createDispatcher({
        store: persistence,
        send: async message => {
          if (message.id.startsWith('rejected')) {
            rejections++
            throw new Error('message too large')
          }
          sentAt = Date.now()
        },
        options: {
          pollIntervalMs: 20,
          pauseMs,
          maxPauseMs: 3_000,
          leaseMs: 100,
          maxLeaseMs: 200,
          sendTimeoutMs: 50
        }
      })
      sut.start()
      // Both have been retried a few times by now
      await until(() => rejections >= 8)
      scheduledDueAt = Date.now()
      await persistence.storeOutgoingMessages([
        outgoingMessage('scheduled', new Date(scheduledDueAt))
      ])
      sut.scheduled(new Date(scheduledDueAt))
      await until(() => sentAt !== undefined)
      await sut.stop()
    })

    it('should send the new message without waiting longer than the shortest pause', () => {
      expect(sentAt! - scheduledDueAt).toBeLessThan(pauseMs + 100)
    })
  })

  describe('when the broker always rejects one message', () => {
    const persistence = preparedInMemoryPersistence()
    const rejectedAttempts: number[] = []
    const delivered: string[] = []
    let stillStored: OutgoingMessage[]

    beforeAll(async () => {
      const earlier = new Date(Date.now() - 1_000)
      await persistence.storeOutgoingMessages([
        outgoingMessage('rejected', earlier),
        outgoingMessage('a'),
        outgoingMessage('b')
      ])
      sut = createDispatcher({
        store: persistence,
        send: async message => {
          if (message.id === 'rejected') {
            rejectedAttempts.push(Date.now())
            throw new Error('message too large')
          }
          delivered.push(message.id)
        },
        options: {
          pollIntervalMs: 10,
          pauseMs: 10,
          leaseMs: 100,
          maxLeaseMs: 150,
          sendTimeoutMs: 50
        }
      })
      sut.start()
      await until(() => rejectedAttempts.length >= 3 && delivered.length === 2)
      await sut.stop()
      stillStored = await persistence.claimDueOutgoingMessages({
        replies: false,
        limit: 10,
        leaseMs: 1,
        maxLeaseMs: 1,
        now: END_OF_TIME
      })
    })

    it('should send the other messages', () => {
      expect(delivered.sort()).toEqual(['a', 'b'])
    })

    it('should keep retrying it, waiting longer each time up to the longest lease', () => {
      const gaps = rejectedAttempts
        .slice(1)
        .map((time, i) => time - rejectedAttempts[i])
      expect(gaps[0]).toBeGreaterThanOrEqual(95)
      expect(gaps[1]).toBeGreaterThanOrEqual(145)
    })

    it('should never delete it', () => {
      expect(stillStored.map(m => m.id)).toEqual(['rejected'])
    })
  })

  describe('when it sends replies', () => {
    const { leaseMs, sendTimeoutMs, pollIntervalMs, errorLogIntervalMs } =
      DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
    let persistence: RecordingPersistence

    /**
     * Creates a dispatcher of replies with the default options, on a store of its own
     */
    const createReplySut = (
      send: (message: OutgoingMessage) => Promise<void>
    ) => {
      persistence = new RecordingPersistence()
      logger = Mock.ofType<Logger>()
      sut = createDispatcher({
        store: persistence,
        send,
        logger: logger.object,
        replies: true
      })
    }

    // On the fake clock, so the real leases and timeouts pass at once
    beforeAll(() => {
      jest.useFakeTimers()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    describe('and it claims', () => {
      const due = reply('due')

      beforeAll(async () => {
        createSut({}, undefined, true)
        claims([due])
        await sut.dispatchDueMessages()
      })

      it('should claim only replies, and no more than it sends at once', () => {
        const { maxLeaseMs } = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
        store.verify(
          async s =>
            s.claimDueOutgoingMessages(
              It.isValue({ replies: true, limit: 10, leaseMs, maxLeaseMs })
            ),
          Times.once()
        )
      })

      it('should send and delete what it claimed', () => {
        expect(wasSent(due)).toEqual(true)
        store.verify(
          async s => s.deleteOutgoingMessages(It.isValue(['due'])),
          Times.once()
        )
      })
    })

    const failures: [string, () => Promise<void>][] = [
      [
        'go to a queue that does not exist',
        async () => {
          throw new EndpointNotFound('requester-queue', 'MyTransport')
        }
      ],
      [
        'are refused for a lack of permission',
        async () => {
          throw new Error('AccessDenied')
        }
      ],
      [
        "fail with an error that can't be read",
        async () => {
          const { proxy, revoke } = Proxy.revocable({}, {})
          revoke()
          throw proxy
        }
      ],
      ['hang', async () => never]
    ]
    describe.each(failures)('and many of them %s', (_name, fail) => {
      const ids = Array.from({ length: 50 }, (_, i) => `reply-${i}`)
      const triedAt = new Map<string, number[]>()
      let pausedAtAnyPoint = false

      beforeAll(async () => {
        createReplySut(async ({ id }) => {
          pausedAtAnyPoint ||= sut.paused
          triedAt.set(id, [...(triedAt.get(id) ?? []), Date.now()])
          await fail()
        })
        await persistence.storeOutgoingMessages(ids.map(id => reply(id)))
        sut.start()
        await jest.advanceTimersByTimeAsync(5 * 60_000)
        pausedAtAnyPoint ||= sut.paused
        await stopOnFakeClock(sut)
      })

      it('should never pause sending', () => {
        expect(pausedAtAnyPoint).toEqual(false)
      })

      it('should keep every one of them', () => {
        expect(persistence.storedIds().sort()).toEqual([...ids].sort())
      })

      it('should try each of them again, but only once its lease has ended', () => {
        ids.forEach(id => {
          const [first, second, third] = triedAt.get(id)!
          expect(second - first).toBeGreaterThanOrEqual(leaseMs)
          if (third !== undefined) {
            expect(third - second).toBeGreaterThanOrEqual(2 * leaseMs)
          }
        })
      })
    })

    describe('and many of them fail', () => {
      const warnings: object[] = []

      beforeAll(async () => {
        createReplySut(async () => {
          throw new Error('AccessDenied')
        })
        logger
          .setup(l => l.warn(It.isAnyString(), It.isAny()))
          .callback((_message: string, context: object) =>
            warnings.push(context)
          )
        await persistence.storeOutgoingMessages(
          Array.from({ length: 50 }, (_, i) => reply(`reply-${i}`))
        )
        sut.start()
        // Each is tried at once, after 30 s, and 60 s after that
        await jest.advanceTimersByTimeAsync(errorLogIntervalMs - 1_000)
      })

      afterAll(async () => stopOnFakeClock(sut))

      it('should warn once a minute, with the number of failures and the latest one', async () => {
        expect(warnings).toEqual([
          expect.objectContaining({
            failuresSinceLastLog: 1,
            messageId: 'reply-0',
            messageName: TestCommand.NAME,
            attempts: 1,
            error: expect.objectContaining({ message: 'AccessDenied' })
          })
        ])
        await jest.advanceTimersByTimeAsync(errorLogIntervalMs)
        expect(warnings).toHaveLength(2)
        // The other 49 first tries, all 50 second tries, and the third try that's logged
        expect(warnings[1]).toMatchObject({
          failuresSinceLastLog: 100,
          attempts: 3
        })
      })
    })

    describe('and the transport does not send to the address of some of them', () => {
      const rejected = Array.from({ length: 50 }, (_, i) => `rejected-${i}`)
      const errors: object[] = []
      const sent: string[] = []

      beforeAll(async () => {
        createReplySut(async ({ id }) => {
          if (rejected.includes(id)) {
            throw new ReturnAddressInvalid('MyTransport', 'Use a queue name.')
          }
          if (id === 'fails') {
            throw new Error('AccessDenied')
          }
          sent.push(id)
        })
        logger
          .setup(l => l.error(It.isAnyString(), It.isAny()))
          .callback((_message: string, context: object) => errors.push(context))
        await persistence.storeOutgoingMessages(
          [...rejected, 'fails', 'good'].map(id => reply(id))
        )
        sut.start()
        // Each is tried at once, after 30 s, and 60 s after that
        await jest.advanceTimersByTimeAsync(errorLogIntervalMs - 1_000)
      })

      afterAll(async () => stopOnFakeClock(sut))

      it('should send the reply after them', () => {
        expect(sent).toEqual(['good'])
        expect(sut.paused).toEqual(false)
      })

      it('should keep them', () => {
        expect(persistence.storedIds()).toEqual([...rejected, 'fails'])
      })

      it('should still warn about a reply that fails for another reason', () => {
        logger.verify(
          l =>
            l.warn(
              It.isAnyString(),
              It.isObjectWith({ messageId: 'fails', failuresSinceLastLog: 1 })
            ),
          Times.once()
        )
      })

      it('should log an error once a minute, with the number of them and the latest one', async () => {
        expect(errors).toEqual([
          expect.objectContaining({
            failuresSinceLastLog: 1,
            messageId: 'rejected-0',
            messageName: TestCommand.NAME,
            attempts: 1
          })
        ])
        await jest.advanceTimersByTimeAsync(errorLogIntervalMs)
        expect(errors).toHaveLength(2)
        // The other 49 first tries, all 50 second tries, and the third try that's logged
        expect(errors[1]).toMatchObject({
          failuresSinceLastLog: 100,
          attempts: 3
        })
      })
    })

    describe('and claims fail, then find nothing due', () => {
      const claimedAt: number[] = []
      let pausedAfterFailure: boolean
      let pausedAfterEmptyClaim: boolean
      const pauseMs = 1_000

      beforeAll(async () => {
        createSut({ pauseMs }, undefined, true)
        store
          .setup(async s => s.claimDueOutgoingMessages(It.isAny()))
          .returns(async () => {
            claimedAt.push(Date.now())
            if (claimedAt.length <= 2) {
              throw new Error('database is down')
            }
            return []
          })
        sut.start()
        await jest.advanceTimersByTimeAsync(0)
        pausedAfterFailure = sut.paused
        await jest.advanceTimersByTimeAsync(3 * pauseMs + 10)
        pausedAfterEmptyClaim = sut.paused
        await stopOnFakeClock(sut)
      })

      it('should pause sending, for longer after each claim that fails', () => {
        expect(pausedAfterFailure).toEqual(true)
        expect(claimedAt[1] - claimedAt[0]).toBeGreaterThanOrEqual(pauseMs)
        expect(claimedAt[2] - claimedAt[1]).toBeGreaterThanOrEqual(2 * pauseMs)
      })

      it('should resume on the first claim that works', () => {
        expect(pausedAfterEmptyClaim).toEqual(false)
      })

      it('should say in its logs that it paused replies', () => {
        logger.verify(
          l =>
            l.warn(
              It.is<string>(message =>
                message.startsWith('Paused sending stored replies')
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('and one of them hangs while many are due', () => {
      const good = Array.from({ length: 40 }, (_, i) => `good-${i}`)
      const sent: string[] = []
      let sending = 0
      let mostHeldAtOnce = 0
      let sentWhileHanging: string[]

      beforeAll(async () => {
        createReplySut(async ({ id }) => {
          sending++
          // Every reply claimed and not finished is being sent
          mostHeldAtOnce = Math.max(
            mostHeldAtOnce,
            persistence.claimedReplies.length - sent.length
          )
          if (id === 'hangs') {
            return never
          }
          await sleep(100)
          sent.push(id)
        })
        await persistence.storeOutgoingMessages(
          ['hangs', ...good].map(id => reply(id))
        )
        sut.start()
        await jest.advanceTimersByTimeAsync(sendTimeoutMs - 1_000)
        sentWhileHanging = [...sent]
        await stopOnFakeClock(sut)
      })

      it('should send the others while it hangs', () => {
        expect(sentWhileHanging.sort()).toEqual([...good].sort())
      })

      it('should never claim more than it can send at once', () => {
        expect(sending).toBeGreaterThan(good.length)
        expect(mostHeldAtOnce).toEqual(10)
      })

      it('should release none of them', () => {
        expect(persistence.released).toEqual([])
      })
    })

    describe('and others become due while the only one being sent hangs', () => {
      const good = Array.from({ length: 30 }, (_, i) => `good-${i}`)
      const sent: string[] = []
      let sentWhileHanging: string[]

      beforeAll(async () => {
        createReplySut(async ({ id }) => {
          if (id === 'hangs') {
            return never
          }
          await sleep(100)
          sent.push(id)
        })
        await persistence.storeOutgoingMessages([reply('hangs')])
        sut.start()
        await jest.advanceTimersByTimeAsync(2_000)
        await persistence.storeOutgoingMessages(good.map(id => reply(id)))
        // One check of the store, then four rounds of up to nine sends
        await jest.advanceTimersByTimeAsync(pollIntervalMs + 500)
        sentWhileHanging = [...sent]
        await stopOnFakeClock(sut)
      })

      it('should send them on every send that is free, without waiting for it', () => {
        expect(sentWhileHanging.sort()).toEqual([...good].sort())
      })
    })

    describe('and more that hang keep arriving than it can try', () => {
      const good = Array.from({ length: 20 }, (_, i) => `good-${i}`)
      const sent: string[] = []

      beforeAll(async () => {
        const failedOnce = new Set<string>()
        createReplySut(async ({ id }) => {
          if (!id.startsWith('good')) {
            return never
          }
          if (!failedOnce.has(id)) {
            failedOnce.add(id)
            throw new Error('broker is briefly unreachable')
          }
          sent.push(id)
        })
        await persistence.storeOutgoingMessages(good.map(id => reply(id)))
        sut.start()
        // It can try one a second when they all hang
        for (let second = 0; second < 6 * 60; second++) {
          await jest.advanceTimersByTimeAsync(1_000)
          await persistence.storeOutgoingMessages(
            Array.from({ length: 5 }, (_, i) => reply(`hangs-${second}-${i}`))
          )
        }
        await stopOnFakeClock(sut)
      }, 60_000)

      it('should still send every good one that failed once', () => {
        expect(sent.sort()).toEqual([...good].sort())
      })
    })

    describe('and it is stopped while it claims them', () => {
      const send = Mock.ofType<() => void>()

      beforeAll(async () => {
        createReplySut(async () => send.object())
        await persistence.storeOutgoingMessages([reply('claimed')])
        const claim = persistence.claimDueOutgoingMessages.bind(persistence)
        persistence.claimDueOutgoingMessages = async options => {
          const claimed = await claim(options)
          await sleep(1_000)
          return claimed
        }
        sut.start()
        await jest.advanceTimersByTimeAsync(500)
        await stopOnFakeClock(sut)
      })

      it('should release them rather than start sending them', () => {
        send.verify(s => s(), Times.never())
        expect(persistence.released).toEqual(['claimed'])
      })
    })

    describe('and a claim returns too late to send what it claimed within the lease', () => {
      const sentAt: number[] = []
      let startedAt: number
      let releasedOnceClaimed: string[]
      const claimTakesMs = leaseMs - sendTimeoutMs + 1_000

      beforeAll(async () => {
        createReplySut(async () => {
          sentAt.push(Date.now())
        })
        await persistence.storeOutgoingMessages([reply('claimed-late')])
        const claim = persistence.claimDueOutgoingMessages.bind(persistence)
        let isFirstClaim = true
        persistence.claimDueOutgoingMessages = async options => {
          const claimed = await claim(options)
          if (isFirstClaim) {
            isFirstClaim = false
            await sleep(claimTakesMs)
          }
          return claimed
        }
        startedAt = Date.now()
        sut.start()
        await jest.advanceTimersByTimeAsync(claimTakesMs + 10)
        releasedOnceClaimed = [...persistence.released]
        await jest.advanceTimersByTimeAsync(pollIntervalMs)
        await stopOnFakeClock(sut)
      })

      it('should release it rather than send it', () => {
        expect(releasedOnceClaimed).toEqual(['claimed-late'])
      })

      it('should send it once, on the next check', () => {
        expect(sentAt).toHaveLength(1)
        expect(sentAt[0] - startedAt).toBeGreaterThan(claimTakesMs)
      })
    })

    describe('and it is stopped while one is being sent', () => {
      let stoppedWhileSending: boolean
      let storedOnceStopped: string[]

      beforeAll(async () => {
        createReplySut(async () => sleep(5_000))
        await persistence.storeOutgoingMessages([reply('slow')])
        sut.start()
        await jest.advanceTimersByTimeAsync(100)
        let hasStopped = false
        const stopping = sut.stop().then(() => {
          hasStopped = true
        })
        await jest.advanceTimersByTimeAsync(4_000)
        stoppedWhileSending = hasStopped
        await jest.advanceTimersByTimeAsync(1_000)
        await stopping
        storedOnceStopped = persistence.storedIds()
      })

      it('should wait for it to be sent and deleted', () => {
        expect(stoppedWhileSending).toEqual(false)
        expect(storedOnceStopped).toEqual([])
      })
    })
  })

  describe('when one dispatcher sends replies and another sends the other messages of a store', () => {
    let persistence: RecordingPersistence
    let sends: TestDispatcher
    let replies: TestDispatcher
    /**
     * What each dispatcher tried to send, and when each message was sent
     */
    let triedBySends: OutgoingMessage[]
    let triedByReplies: OutgoingMessage[]
    let sentAt: Map<string, number[]>

    /**
     * Starts both dispatchers with the default options, on a store of their own
     * @param send sends a message on the transport, for either of them
     */
    const startBoth = async (
      send: (message: OutgoingMessage) => Promise<void>,
      ...stored: OutgoingMessage[]
    ) => {
      persistence = new RecordingPersistence()
      triedBySends = []
      triedByReplies = []
      sentAt = new Map()
      const create = (sendsReplies: boolean, tried: OutgoingMessage[]) =>
        createDispatcher({
          store: persistence,
          send: async message => {
            tried.push(message)
            await send(message)
            sentAt.set(message.id, [
              ...(sentAt.get(message.id) ?? []),
              Date.now()
            ])
          },
          replies: sendsReplies
        })
      sends = create(false, triedBySends)
      replies = create(true, triedByReplies)
      await persistence.storeOutgoingMessages(stored)
      sends.start()
      replies.start()
    }

    beforeAll(() => {
      jest.useFakeTimers()
    })

    afterAll(() => {
      jest.useRealTimers()
    })

    describe('and a message is sent while 200 replies hang', () => {
      beforeAll(async () => {
        await startBoth(
          async ({ kind }) => (kind === 'reply' ? never : undefined),
          ...Array.from({ length: 200 }, (_, i) => reply(`reply-${i}`))
        )
        await jest.advanceTimersByTimeAsync(5_000)
        await persistence.storeOutgoingMessages([outgoingMessage('good')])
        await jest.advanceTimersByTimeAsync(1_010)
      })

      afterAll(async () => stopOnFakeClock(sends, replies))

      it('should send it on the next check', () => {
        expect(sentAt.get('good')).toHaveLength(1)
      })

      it('should only send each kind from its own dispatcher', () => {
        expect(triedBySends.map(({ kind }) => kind)).toEqual(['send'])
        expect(new Set(triedByReplies.map(({ kind }) => kind))).toEqual(
          new Set(['reply'])
        )
      })
    })

    describe('and the broker is down for a while with both stored', () => {
      const ids = Array.from({ length: 200 }, (_, i) => i)
      let isDown = true
      let pausedInOutage: boolean
      let sendsTriedInOutage: number
      let storedInOutage: number
      let recoveredAt: number

      beforeAll(async () => {
        await startBoth(
          async () => {
            if (isDown) {
              throw new Error('broker is unreachable')
            }
          },
          ...ids.map(i => outgoingMessage(`send-${i}`)),
          ...ids.map(i => reply(`reply-${i}`))
        )
        await jest.advanceTimersByTimeAsync(10 * 60_000)
        pausedInOutage = sends.paused
        sendsTriedInOutage = triedBySends.length
        storedInOutage = persistence.storedIds().length
        isDown = false
        recoveredAt = Date.now()
        // The longest a reply is leased for
        await jest.advanceTimersByTimeAsync(5 * 60_000 + 1_010)
        await stopOnFakeClock(sends, replies)
      })

      it('should pause sending the other messages', () => {
        expect(pausedInOutage).toEqual(true)
        // Ten at once, then up to three each time it probes, which is up to a minute apart
        expect(sendsTriedInOutage).toBeLessThan(60)
      })

      it('should delete none of them while it is down', () => {
        expect(storedInOutage).toEqual(2 * ids.length)
      })

      it('should resume, and send every message once', () => {
        expect(sends.paused).toEqual(false)
        expect(sentAt.size).toEqual(2 * ids.length)
        expect(
          [...sentAt.values()].every(({ length }) => length === 1)
        ).toEqual(true)
        expect(persistence.storedIds()).toEqual([])
      })

      it('should send the other messages as soon as a probe is sent', () => {
        const lastSentAt = Math.max(
          ...ids.map(i => sentAt.get(`send-${i}`)![0])
        )
        // Probes are a minute apart by now, and the last few tried are leased for up to five minutes
        const resumedAt = Math.min(...ids.map(i => sentAt.get(`send-${i}`)![0]))
        expect(resumedAt - recoveredAt).toBeLessThanOrEqual(61_000)
        expect(lastSentAt - recoveredAt).toBeLessThanOrEqual(5 * 60_000 + 1_010)
      })
    })

    describe('and replies that cannot be delivered are stored while the broker is down', () => {
      let isDown = true
      let recoveredAt: number

      beforeAll(async () => {
        await startBoth(
          async ({ kind }) => {
            if (isDown || kind === 'reply') {
              throw new Error(isDown ? 'broker is unreachable' : 'AccessDenied')
            }
          },
          outgoingMessage('failing-1'),
          outgoingMessage('failing-2'),
          ...Array.from({ length: 300 }, (_, i) => reply(`reply-${i}`))
        )
        await jest.advanceTimersByTimeAsync(10 * 60_000)
        await persistence.storeOutgoingMessages([
          outgoingMessage('good-1'),
          outgoingMessage('good-2')
        ])
        isDown = false
        recoveredAt = Date.now()
        await jest.advanceTimersByTimeAsync(62_000)
        await stopOnFakeClock(sends, replies)
      })

      it('should send the other messages after the first probe that works', () => {
        ;['good-1', 'good-2'].forEach(id =>
          expect(sentAt.get(id)![0] - recoveredAt).toBeLessThanOrEqual(61_000)
        )
      })

      it('should keep the replies', () => {
        expect(
          persistence.storedIds().filter(id => id.startsWith('reply'))
        ).toHaveLength(300)
      })
    })
  })
})

describe('isOutgoingMessageStore', () => {
  describe('when given InMemoryPersistence', () => {
    it('should be true', () => {
      expect(isOutgoingMessageStore(new InMemoryPersistence())).toEqual(true)
    })
  })

  describe('when given a persistence without the outgoing message methods', () => {
    it('should be false', () => {
      expect(isOutgoingMessageStore({} as Persistence)).toEqual(false)
    })
  })
})
