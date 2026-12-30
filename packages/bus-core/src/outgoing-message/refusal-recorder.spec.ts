import { Mock } from 'typemoq'
import { Logger } from '../logger'
import {
  createStoredMessage,
  RecordingLogger,
  ShortLeasePersistence,
  TestCommand
} from '../test'
import { EndpointNotFound, MessageNotSendable } from '../transport/error'
import { sleep } from '../util'
import { createDispatcher } from './test/create-dispatcher'

const createStore = () => {
  const store = new ShortLeasePersistence(1)
  store.prepare({ loggerFactory: () => Mock.ofType<Logger>().object })
  return store
}

describe('RefusalRecorder', () => {
  describe.each([
    ['sends', false],
    ['replies', true]
  ])('when %s time out, and are refused after that', (_name, replies) => {
    let listed: unknown[]
    let tries = 0

    beforeAll(async () => {
      const store = createStore()
      const sut = createDispatcher({
        store,
        replies,
        parkAfterRefusals: 1,
        options: { sendTimeoutMs: 5, leaseMs: 30_000, pollIntervalMs: 5 },
        send: async () => {
          tries++
          await sleep(30)
          throw new EndpointNotFound('TestTransport')
        }
      })
      await store.storeOutgoingMessages([
        createStoredMessage('slow', new TestCommand(), {
          kind: replies ? 'reply' : 'send'
        })
      ])
      for (let i = 0; i < 3; i++) {
        await sut.dispatchDueMessages()
        await sleep(40)
      }
      listed = await store.listParkedOutgoingMessages({ limit: 1 })
    })

    it('should not count them', () => {
      expect(tries).toBeGreaterThanOrEqual(3)
      expect(listed).toEqual([])
    })
  })

  describe('when the store fails to record refusals', () => {
    const logger = new RecordingLogger()
    let calls = 0
    let tries = 0

    beforeAll(async () => {
      const store = createStore()
      store.recordRefusedOutgoingMessages = async () => {
        calls++
        throw new Error('Column missing')
      }
      const sut = createDispatcher({
        store,
        logger: logger.factory('test'),
        parkAfterRefusals: 1,
        send: async () => {
          tries++
          throw new MessageNotSendable('test', 'TestTransport', 'too large')
        }
      })
      await store.storeOutgoingMessages([
        createStoredMessage('refused', new TestCommand())
      ])
      for (let i = 0; i < 3; i++) {
        await sut.dispatchDueMessages()
        await sleep(5)
      }
    })

    it('should record each refusal once, and keep trying the message', () => {
      expect(tries).toEqual(3)
      expect(calls).toEqual(3)
    })

    it('should log it at most once an interval', () => {
      expect(logger.holding('Failed to count')).toHaveLength(1)
    })
  })

  describe.each([
    ['to record refusals', false],
    ['to record refusals and to list the parked messages', true]
  ])(
    'when the store throws before it returns a promise, %s',
    (_name, listThrows) => {
      const logger = new RecordingLogger()
      let tries = 0

      beforeAll(async () => {
        const store = createStore()
        store.recordRefusedOutgoingMessages = () => {
          throw new Error('Column missing')
        }
        if (listThrows) {
          store.listParkedOutgoingMessages = () => {
            throw new Error('Column missing')
          }
        }
        const sut = createDispatcher({
          store,
          logger: logger.factory('test'),
          parkAfterRefusals: 1,
          send: async () => {
            tries++
            throw new MessageNotSendable('test', 'TestTransport', 'too large')
          }
        })
        await store.storeOutgoingMessages([
          createStoredMessage('refused', new TestCommand())
        ])
        for (let i = 0; i < 3; i++) {
          await sut.dispatchDueMessages()
          await sleep(5)
        }
        await sut.stop()
      })

      it('should keep trying the message, and log that it was not counted', () => {
        expect(tries).toEqual(3)
        expect(logger.holding('Failed to count')).toHaveLength(1)
      })
    }
  )

  describe('when the store parks messages, but its answer is lost', () => {
    const logger = new RecordingLogger()

    beforeAll(async () => {
      const store = createStore()
      const record = store.recordRefusedOutgoingMessages.bind(store)
      store.recordRefusedOutgoingMessages = async (...args) => {
        await record(...args)
        throw new Error('Connection lost')
      }
      const sut = createDispatcher({
        store,
        logger: logger.factory('test'),
        parkAfterRefusals: 1,
        send: async () => {
          throw new MessageNotSendable('test', 'TestTransport', 'too large')
        }
      })
      await store.storeOutgoingMessages([
        createStoredMessage('refused', new TestCommand())
      ])
      sut.start()
      await sleep(50)
      await sut.stop()
    })

    it('should log that they are parked, and not that they were not counted', () => {
      expect(logger.holding('Parked stored messages')).toHaveLength(1)
      expect(logger.holding('Failed to count')).toEqual([])
    })
  })

  describe('when many messages are parked at once', () => {
    const logger = new RecordingLogger()
    const count = 50
    const parkedCounts = () =>
      logger
        .holding('Parked stored messages')
        .map(log => Number(/parkedSinceLastLog: (\d+)/.exec(log)![1]))
    let countsOnceIntervalEnded: number[]

    beforeAll(async () => {
      const store = createStore()
      const sut = createDispatcher({
        store,
        replies: true,
        logger: logger.factory('test'),
        options: { errorLogIntervalMs: 200 },
        parkAfterRefusals: 1,
        send: async () => {
          throw new EndpointNotFound('TestTransport')
        }
      })
      await store.storeOutgoingMessages(
        Array.from({ length: count }, (_, i) =>
          createStoredMessage(`refused-${i}`, new TestCommand(), {
            kind: 'reply'
          })
        )
      )
      sut.start()
      await sleep(500)
      countsOnceIntervalEnded = parkedCounts()
      await sut.stop()
    })

    it('should log how many there were, without waiting for another or a stop', () => {
      expect(countsOnceIntervalEnded.reduce((a, b) => a + b, 0)).toEqual(count)
      expect(countsOnceIntervalEnded.length).toBeLessThanOrEqual(3)
      expect(parkedCounts()).toEqual(countsOnceIntervalEnded)
    })
  })

  describe('when a dispatcher stops while a refusal is being recorded', () => {
    let isRecorded = false
    let wasRecordedOnceStopped: boolean

    beforeAll(async () => {
      const store = createStore()
      let startRecording: () => void
      const recording = new Promise<void>(resolve => {
        startRecording = resolve
      })
      store.recordRefusedOutgoingMessages = async () => {
        startRecording()
        await sleep(100)
        isRecorded = true
        return []
      }
      const sut = createDispatcher({
        store,
        replies: true,
        parkAfterRefusals: 1,
        send: async () => {
          throw new EndpointNotFound('TestTransport')
        }
      })
      await store.storeOutgoingMessages([
        createStoredMessage('refused', new TestCommand(), { kind: 'reply' })
      ])
      sut.start()
      await recording
      await sut.stop()
      wasRecordedOnceStopped = isRecorded
    })

    it('should wait for it', () => {
      expect(wasRecordedOnceStopped).toEqual(true)
    })
  })
})
