import { IMock, It, Mock, Times } from 'typemoq'
import { Logger } from '../logger'
import { TestCommand } from '../test/test-command'
import { ReturnAddressInvalid } from '../transport/error'
import { CoreDependencies, sleep } from '../util'
import { InMemoryPersistence, Persistence } from '../workflow/persistence'
import { OutgoingMessage } from './outgoing-message'
import {
  DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
  isOutgoingMessageStore,
  OutgoingMessageDispatcher,
  OutgoingMessageDispatcherOptions,
  OutgoingMessageStore,
  PeriodicTask
} from './outgoing-message-dispatcher'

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
  let sut: OutgoingMessageDispatcher
  let store: IMock<OutgoingMessageStore>
  let sender: IMock<Sender>
  let logger: IMock<Logger>
  let claimLimits: number[]

  const createSut = (
    options: Partial<OutgoingMessageDispatcherOptions> = {},
    periodicTask?: PeriodicTask
  ) => {
    store = Mock.ofType<OutgoingMessageStore>()
    sender = Mock.ofType<Sender>()
    logger = Mock.ofType<Logger>()
    sut = new OutgoingMessageDispatcher(
      store.object,
      async message => sender.object.send(message),
      logger.object,
      { ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS, ...options },
      periodicTask
    )
  }

  /**
   * Has the store return each batch in turn from successive claims, and nothing after that
   */
  const claims = (...batches: OutgoingMessage[][]) => {
    let claim = 0
    claimLimits = []
    store
      .setup(async s =>
        s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
      )
      .returns(async limit => {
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
        async s => s.claimDueOutgoingMessages(claimLimit, leaseMs, maxLeaseMs),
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

  describe('when the transport does not send to the addresses of two replies in a row', () => {
    const rejected = [
      outgoingMessage('rejected-1'),
      outgoingMessage('rejected-2')
    ]
    const good = outgoingMessage('good')

    beforeAll(async () => {
      createSut()
      claims([...rejected, good])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id !== 'good') {
            throw new ReturnAddressInvalid('MyTransport', 'Use a queue name.')
          }
        })
      await sut.dispatchDueMessages()
    })

    it('should not pause sending', () => {
      expect(sut.paused).toEqual(false)
    })

    it('should send the message after them', () => {
      expect(wasSent(good)).toEqual(true)
    })

    it('should keep both replies', () => {
      store.verify(
        async s => s.deleteOutgoingMessages(It.isAny()),
        Times.once()
      )
      store.verify(
        async s => s.deleteOutgoingMessages(It.isValue(['good'])),
        Times.once()
      )
    })

    it('should log each of them as an error', () => {
      rejected.forEach(({ id }) =>
        logger.verify(
          l =>
            l.error(
              It.isAnyString(),
              It.isObjectWith({ messageId: id, messageName: TestCommand.NAME })
            ),
          Times.once()
        )
      )
    })
  })

  describe('when a message fails to send either side of a reply to an address the transport does not send to', () => {
    beforeAll(async () => {
      createSut()
      claims(
        [outgoingMessage('failing-1')],
        [outgoingMessage('rejected')],
        [outgoingMessage('failing-2')]
      )
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          throw message.id === 'rejected'
            ? new ReturnAddressInvalid('MyTransport', 'Use a queue name.')
            : new Error('broker is unreachable')
        })
      await sut.dispatchDueMessages()
      await sut.dispatchDueMessages()
      await sut.dispatchDueMessages()
    })

    it('should still pause sending, since two messages failed in a row', () => {
      expect(sut.paused).toEqual(true)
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
      sut = new OutgoingMessageDispatcher(
        persistence,
        async ({ id }, timeoutMs) => {
          timeouts.set(id, timeoutMs)
          if (id !== 'probe') {
            throw new Error('broker is unreachable')
          }
        },
        Mock.ofType<Logger>().object,
        {
          ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
          sendTimeoutMs,
          pauseMs: 10
        }
      )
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

  describe('when sending is paused and the probe finds replies to addresses the transport does not send to', () => {
    const pauseMs = 20
    const failing = [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
    const rejected = [
      outgoingMessage('rejected-1'),
      outgoingMessage('rejected-2')
    ]
    const good = outgoingMessage('good')

    beforeAll(async () => {
      createSut({ pauseMs })
      claims(failing, [rejected[0]], [rejected[1]], [good])
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          if (message.id.startsWith('rejected')) {
            throw new ReturnAddressInvalid('MyTransport', 'Use a queue name.')
          }
          if (message.id.startsWith('failing')) {
            throw new Error('broker is unreachable')
          }
        })
      await sut.dispatchDueMessages()
      // One probe, which tries each of them in turn
      await sut.dispatchDueMessages()
    })

    it('should resume sending on the message after them', () => {
      expect(wasSent(good)).toEqual(true)
      expect(sut.paused).toEqual(false)
    })

    it('should keep both replies', () => {
      store.verify(
        async s => s.deleteOutgoingMessages(It.isAny()),
        Times.once()
      )
    })

    it('should log each of them as an error', () => {
      rejected.forEach(({ id }) =>
        logger.verify(
          l => l.error(It.isAnyString(), It.isObjectWith({ messageId: id })),
          Times.once()
        )
      )
    })
  })

  describe('when every message a probe tries is a reply to an address the transport does not send to', () => {
    let claimTimes: number[]

    beforeAll(async () => {
      jest.useFakeTimers()
      createSut({ pauseMs: 20, maxPauseMs: 1_000 })
      claimTimes = []
      store
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
        .returns(async limit => {
          claimTimes.push(Date.now())
          return limit === 1
            ? [outgoingMessage(`rejected-${claimTimes.length}`)]
            : [outgoingMessage('failing-1'), outgoingMessage('failing-2')]
        })
      sender
        .setup(async s => s.send(It.isAny()))
        .returns(async message => {
          throw message.id.startsWith('rejected')
            ? new ReturnAddressInvalid('MyTransport', 'Use a queue name.')
            : new Error('broker is unreachable')
        })
      sut.start()
      await jest.advanceTimersByTimeAsync(100)
      const stopped = sut.stop()
      await jest.advanceTimersByTimeAsync(100)
      await stopped
      jest.useRealTimers()
    })

    it('should try a few messages in each probe, and not wait longer before the next', () => {
      const probes = claimTimes.slice(1).map(time => time - claimTimes[0])
      expect(probes.slice(0, 3).every(time => time === probes[0])).toEqual(true)
      expect(probes.slice(3, 6).every(time => time === probes[3])).toEqual(true)
      expect(probes[3] - probes[0]).toBeLessThan(2 * 20)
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
        .returns(async limit => {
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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

  describe('when it is stopped', () => {
    let claimsAfterStop: number

    beforeAll(async () => {
      createSut({ pollIntervalMs: 20 })
      let claimCount = 0
      store
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
        .setup(async s =>
          s.claimDueOutgoingMessages(It.isAny(), It.isAny(), It.isAny())
        )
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
      sut = new OutgoingMessageDispatcher(
        persistence,
        async message => {
          pausedAtAnyPoint ||= sut.paused
          if (message.id === 'rejected') {
            throw new Error('message too large')
          }
          deliveredAt.set(message.id, Date.now())
        },
        Mock.ofType<Logger>().object,
        {
          ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
          pollIntervalMs: 20,
          claimLimit: 10,
          leaseMs: 200,
          maxLeaseMs: 400,
          sendTimeoutMs: 50
        }
      )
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
      sut = new OutgoingMessageDispatcher(
        persistence,
        async message => {
          if (message.id.startsWith('rejected')) {
            rejections++
            throw new Error('message too large')
          }
          sentAt = Date.now()
        },
        Mock.ofType<Logger>().object,
        {
          ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
          pollIntervalMs: 20,
          pauseMs,
          maxPauseMs: 3_000,
          leaseMs: 100,
          maxLeaseMs: 200,
          sendTimeoutMs: 50
        }
      )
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
      sut = new OutgoingMessageDispatcher(
        persistence,
        async message => {
          if (message.id === 'rejected') {
            rejectedAttempts.push(Date.now())
            throw new Error('message too large')
          }
          delivered.push(message.id)
        },
        Mock.ofType<Logger>().object,
        {
          ...DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
          pollIntervalMs: 10,
          pauseMs: 10,
          leaseMs: 100,
          maxLeaseMs: 150,
          sendTimeoutMs: 50
        }
      )
      sut.start()
      await until(() => rejectedAttempts.length >= 3 && delivered.length === 2)
      await sut.stop()
      stillStored = await persistence.claimDueOutgoingMessages(
        10,
        1,
        1,
        END_OF_TIME
      )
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
