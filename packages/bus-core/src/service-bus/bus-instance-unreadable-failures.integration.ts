import { MessageAttributes } from '@node-ts/bus-messages'
import { once } from 'node:events'
import { HandlerDispatchRejected, handlerFor } from '../handler'
import { Logger, LoggerFactory } from '../logger'
import { deadLetter, MessageFailure, retry } from '../recoverability'
import {
  deeplyNested,
  RecordingInMemoryQueue,
  TestCommand,
  testMessageTypes,
  unreadableErrors
} from '../test'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

/**
 * Writes each log as JSON, as winston does, so it throws on a value `JSON.stringify` can't write
 * @param lines where it writes the logs
 */
const jsonLogger = (lines: string[] = []): Logger => {
  const log = (message: string, meta?: object) => {
    lines.push(JSON.stringify({ message, ...meta }))
  }
  return {
    debug: log,
    trace: log,
    info: log,
    warn: log,
    error: log,
    fatal: log
  }
}

/**
 * Handles a message that fails every time, retrying it once
 * @returns the bus, which has stopped, and what happened to the message
 */
const failMessage = async (
  createError: () => unknown,
  attributes: Partial<MessageAttributes> = {},
  command: TestCommand = new TestCommand(),
  loggerFactory: LoggerFactory = () => jsonLogger()
) => {
  const queue = new RecordingInMemoryQueue(() => undefined, {
    receiveTimeoutMs: 50
  })
  const policyErrors: unknown[] = []
  const bus = Bus.configure()
    .withMessageTypes(testMessageTypes)
    .withLogger(loggerFactory)
    .withTransport(queue)
    .withRecoverability(({ error, failedAttempts }) => {
      policyErrors.push(error)
      return failedAttempts < 2 ? retry(0) : deadLetter()
    })
    .withHandler(
      handlerFor(TestCommand, async () => {
        throw createError()
      })
    )
    .build()
  await bus.initialize()
  const failed = once(queue.settled, 'failed')
  await bus.start()
  await bus.send(command, attributes)
  const [, failure] = (await failed) as [unknown, MessageFailure]
  await bus.stop()
  return { bus, queue, policyErrors, failure }
}

describe('BusInstance unreadable failures', () => {
  let bus: BusInstance
  let queue: RecordingInMemoryQueue
  let policyErrors: unknown[]
  let failure: MessageFailure

  const itShouldRetryAndDeadLetter = () => {
    it('should ask the policy about the handler error on each attempt', () => {
      expect(policyErrors).toHaveLength(2)
      policyErrors.forEach(error =>
        expect(error).toBeInstanceOf(HandlerDispatchRejected)
      )
    })

    it('should dead-letter the message once, with its failure', () => {
      expect(queue.depth).toEqual(0)
      expect(queue.deadLetterQueueDepth).toEqual(1)
      expect(failure).toMatchObject({
        error: { name: expect.any(String), message: expect.any(String) },
        failedAttempts: 2,
        endpoint: 'in-memory'
      })
    })
  }

  describe.each(unreadableErrors)(
    'when a handler throws $name',
    ({ create }) => {
      beforeAll(async () => {
        ;({ bus, queue, policyErrors, failure } = await failMessage(create))
      })

      afterAll(async () => bus.dispose())

      itShouldRetryAndDeadLetter()
    }
  )

  describe.each(unreadableErrors)(
    'when incoming middleware throws $name',
    ({ create }) => {
      const queue = new RecordingInMemoryQueue(() => undefined, {
        receiveTimeoutMs: 50
      })
      let bus: BusInstance

      beforeAll(async () => {
        bus = Bus.configure()
          .withMessageTypes(testMessageTypes)
          .withLogger(() => jsonLogger())
          .withTransport(queue)
          .withRecoverability(() => deadLetter())
          .withMiddleware({
            incoming: async () => {
              throw create()
            }
          })
          .withHandler(handlerFor(TestCommand, async () => undefined))
          .build()
        await bus.initialize()
        const failed = once(queue.settled, 'failed')
        await bus.start()
        await bus.send(new TestCommand())
        await failed
      })

      afterAll(async () => bus.dispose())

      it('should dead-letter the message', () => {
        expect(queue.deadLetterQueueDepth).toEqual(1)
      })
    }
  )

  describe('when a message with a deeply nested messageId fails', () => {
    beforeAll(async () => {
      ;({ bus, queue, policyErrors, failure } = await failMessage(
        () => new Error('Handler failed'),
        { messageId: deeplyNested() as string }
      ))
    })

    afterAll(async () => bus.dispose())

    itShouldRetryAndDeadLetter()

    it('should leave the messageId out of the failure', () => {
      expect(failure.messageId).toBeUndefined()
    })
  })

  describe('when a message with a deeply nested field fails, and the logger writes JSON', () => {
    beforeAll(async () => {
      ;({ bus, queue, policyErrors, failure } = await failMessage(
        () => new Error('Handler failed'),
        {},
        Object.assign(new TestCommand(), { nested: deeplyNested() })
      ))
    })

    afterAll(async () => bus.dispose())

    itShouldRetryAndDeadLetter()
  })

  describe.each([
    { name: 'the error has a bigint', error: { id: 12n }, body: {} },
    { name: 'the body is deeply nested', error: {}, body: deeplyNested() }
  ])(
    'when a handler fails, $name and the logger writes JSON',
    ({ error, body }) => {
      const lines: string[] = []

      beforeAll(async () => {
        ;({ bus } = await failMessage(
          () => Object.assign(new Error('Out of stock'), error),
          {},
          Object.assign(new TestCommand(), { body }),
          () => jsonLogger(lines)
        ))
      })

      afterAll(async () => bus.dispose())

      it('should log the error and the message it happened to on each attempt', () => {
        const logs = lines
          .map(line => JSON.parse(line) as Record<string, unknown>)
          .filter(
            ({ message }) => message === 'Message was unsuccessfully handled'
          )
        expect(logs).toHaveLength(2)
        logs.forEach(log =>
          expect(log).toMatchObject({
            messageName: TestCommand.NAME,
            error: {
              message: expect.stringContaining('Out of stock'),
              rejections: [{ message: 'Out of stock' }]
            }
          })
        )
      })
    }
  )
})
