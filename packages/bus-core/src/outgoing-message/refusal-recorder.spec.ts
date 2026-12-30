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
