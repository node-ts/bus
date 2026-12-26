import { Message } from '@node-ts/bus-messages'
import { once } from 'node:events'
import { It, Mock, Times } from 'typemoq'
import { handlerFor, HandlerNotRegistered } from '../handler'
import { Logger } from '../logger'
import {
  defaultRecoverability,
  MessageFailure,
  RecoverabilityPolicy
} from '../recoverability'
import {
  RecordingInMemoryQueue,
  TestCommand,
  TestCommand2,
  testMessageTypes
} from '../test'
import { Transport, TransportInitializationOptions } from '../transport'
import {
  InMemoryPersistence,
  Workflow,
  WorkflowMapper,
  WorkflowState
} from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { UnhandledMessagesOptions } from './unhandled-messages-options'

const MAX_ATTEMPTS = 3

const retryQuickly = (maxAttempts: number): RecoverabilityPolicy =>
  defaultRecoverability({ maxAttempts, delay: 5 })

/**
 * Queues `TestCommand2` and messages without a name even if they have no handler, as a broker does.
 * `InMemoryQueue` drops them.
 */
class BrokerQueue extends RecordingInMemoryQueue {
  constructor() {
    super(() => undefined, { receiveTimeoutMs: 50 })
  }

  async initialize(options?: TransportInitializationOptions): Promise<void> {
    const handlerRegistry = options!.handlerRegistry
    await super.initialize({
      ...options!,
      handlerRegistry: Object.create(handlerRegistry, {
        getMessageNames: {
          value: () => [
            ...handlerRegistry.getMessageNames(),
            TestCommand2.NAME,
            undefined
          ]
        }
      }) as typeof handlerRegistry
    })
  }
}

/**
 * Runs a bus that handles `TestCommand` until the message it's given is deleted or dead-lettered
 */
const settle = async (
  message: object,
  configure: (configuration: BusConfiguration) => BusConfiguration = c => c
) => {
  const queue = new BrokerQueue()
  const logger = Mock.ofType<Logger>()
  let returns = 0
  let failure: MessageFailure | undefined
  let deleted = false
  queue.settled.on('returned', () => returns++)
  queue.settled.on('failed', (_, f: MessageFailure) => (failure = f))
  queue.settled.on('deleted', () => (deleted = true))
  const bus = configure(
    Bus.configure()
      .withMessageTypes(testMessageTypes)
      .withLogger(() => logger.object)
      .withTransport(queue)
      .withRecoverability(retryQuickly(MAX_ATTEMPTS))
      .withHandler(handlerFor(TestCommand, async () => undefined))
  ).build()
  await bus.initialize()
  const settled = Promise.race([
    once(queue.settled, 'deleted'),
    once(queue.settled, 'failed')
  ])
  await queue.send(message as Message)
  await bus.start()
  await settled
  await bus.dispose()
  return { queue, logger, returns, failure, deleted }
}

class UnmatchedWorkflowState extends WorkflowState {
  static NAME = '@node-ts/bus-core/test-unmatched-workflow-state'
  $name = UnmatchedWorkflowState.NAME
}

class UnmatchedWorkflow extends Workflow<UnmatchedWorkflowState> {
  configureWorkflow(
    mapper: WorkflowMapper<UnmatchedWorkflowState, UnmatchedWorkflow>
  ): void {
    mapper
      .withState(UnmatchedWorkflowState)
      .startedBy(TestCommand, 'start')
      .when(TestCommand2, 'next')
  }

  async start(): Promise<Partial<UnmatchedWorkflowState>> {
    return {}
  }

  async next(): Promise<Partial<UnmatchedWorkflowState>> {
    return {}
  }
}

const unmatchedWorkflowTypes = {
  messages: { [UnmatchedWorkflowState.NAME]: UnmatchedWorkflowState.NAME },
  types: { [UnmatchedWorkflowState.NAME]: { fields: {} } }
}

describe('BusInstance unhandled messages', () => {
  describe.each([
    { mode: 'without an outbox', withOutbox: false },
    { mode: 'with withOutbox() and a shared persistence', withOutbox: true }
  ])(
    'when an old and a new instance read one queue $mode',
    ({ withOutbox }) => {
      const queue = new RecordingInMemoryQueue(() => undefined, {
        receiveTimeoutMs: 50
      })
      const persistence = new InMemoryPersistence()
      const handled: Message[] = []
      let returns = 0
      let oldInstance: BusInstance
      let newInstance: BusInstance

      const buildInstance = (
        configure: (configuration: BusConfiguration) => BusConfiguration
      ): BusInstance => {
        const configuration = configure(
          Bus.configure()
            .withMessageTypes(testMessageTypes)
            .withLogger(() => Mock.ofType<Logger>().object)
            // A transport can't be shared, so each instance gets its own view of the one queue
            .withTransport(Object.create(queue) as Transport)
            .withPersistence(persistence)
            // Enough attempts that the old instance can't use them all up while both run
            .withRecoverability(retryQuickly(1_000))
            .withHandler(handlerFor(TestCommand, async () => undefined))
        )
        return (withOutbox ? configuration.withOutbox() : configuration).build()
      }

      beforeAll(async () => {
        queue.settled.on('returned', () => returns++)
        oldInstance = buildInstance(configuration => configuration)
        newInstance = buildInstance(configuration =>
          configuration.withHandler(
            handlerFor(TestCommand2, async command => {
              handled.push(command)
            })
          )
        )
        await oldInstance.initialize()
        await newInstance.initialize()
        await oldInstance.start()

        const settledByOldInstance = Promise.race([
          once(queue.settled, 'returned'),
          once(queue.settled, 'deleted')
        ])
        await newInstance.send(new TestCommand2())
        await settledByOldInstance
        await newInstance.start()
        await queue.idle()
      })

      afterAll(async () => {
        await oldInstance.dispose()
        await newInstance.dispose()
      })

      it('should return the message to the queue from the old instance', () => {
        expect(returns).toBeGreaterThanOrEqual(1)
      })

      it('should handle it once on the new instance', () => {
        expect(handled).toHaveLength(1)
        expect(handled[0].$name).toEqual(TestCommand2.NAME)
      })

      it('should not dead-letter it', () => {
        expect(queue.deadLetterQueueDepth).toEqual(0)
      })
    }
  )

  describe('when no instance has a handler for a message', () => {
    let result: Awaited<ReturnType<typeof settle>>

    beforeAll(async () => {
      result = await settle(new TestCommand2())
    })

    it('should retry it until the policy is out of attempts', () => {
      expect(result.returns).toEqual(MAX_ATTEMPTS - 1)
    })

    it('should dead-letter it with a failure that names the message', () => {
      expect(result.failure).toMatchObject({
        error: {
          name: 'HandlerNotRegistered',
          message: `No handler is registered for message ${TestCommand2.NAME}`
        },
        failedAttempts: MAX_ATTEMPTS
      })
      expect(result.queue.deadLetterQueueDepth).toEqual(1)
    })

    it('should warn about it once over all its attempts', () => {
      result.logger.verify(
        l =>
          l.warn(
            'No handlers were registered for message',
            It.isObjectWith({ messageName: TestCommand2.NAME })
          ),
        Times.once()
      )
    })

    it('should not log an error', () => {
      result.logger.verify(l => l.error(It.isAny(), It.isAny()), Times.never())
    })
  })

  describe('when a message without a name matches no custom handler', () => {
    const systemMessage = { Event: 's3:TestEvent' }
    let result: Awaited<ReturnType<typeof settle>>

    beforeAll(async () => {
      result = await settle(systemMessage, configuration =>
        configuration.withCustomHandler(async () => undefined, {
          resolveWith: (message: object) => 'Records' in message
        })
      )
    })

    it('should dead-letter it once it is out of attempts', () => {
      expect(result.returns).toEqual(MAX_ATTEMPTS - 1)
      expect(result.failure).toMatchObject({
        error: {
          name: 'HandlerNotRegistered',
          message: 'No handler is registered for a message that has no $name'
        },
        failedAttempts: MAX_ATTEMPTS
      })
    })

    it('should warn about it once', () => {
      result.logger.verify(
        l => l.warn('No handlers were registered for message', It.isAny()),
        Times.once()
      )
    })
  })

  describe('when unhandled messages are discarded', () => {
    const cases: {
      name: string
      message: object
      discard: UnhandledMessagesOptions['discard']
    }[] = [
      { name: 'with true', message: new TestCommand2(), discard: true },
      {
        name: 'with a function that matches the message',
        message: new TestCommand2(),
        discard: ({ $name }) => $name === TestCommand2.NAME
      },
      {
        name: 'with a function that matches a message without a name',
        message: { Event: 's3:TestEvent' },
        discard: message => 'Event' in message
      }
    ]

    describe.each(cases)('$name', ({ message, discard }) => {
      const settledInMiddleware: string[] = []
      let result: Awaited<ReturnType<typeof settle>>

      beforeAll(async () => {
        result = await settle(message, configuration =>
          configuration
            .withUnhandledMessages({ discard })
            // Registered after the option, but still runs outside the discard
            .withMiddleware({
              incoming: async (_, next) => {
                await next().then(
                  () => settledInMiddleware.push('resolved'),
                  (error: unknown) => {
                    settledInMiddleware.push('rejected')
                    throw error
                  }
                )
              }
            })
        )
      })

      it('should delete the message without retrying it', () => {
        expect(result.deleted).toEqual(true)
        expect(result.returns).toEqual(0)
        expect(result.queue.deadLetterQueueDepth).toEqual(0)
      })

      it("should resolve the middleware's next()", () => {
        expect(settledInMiddleware).toEqual(['resolved'])
      })
    })
  })

  describe('when unhandled messages are not discarded', () => {
    const cases: {
      name: string
      discard: UnhandledMessagesOptions['discard']
      errorName: string
    }[] = [
      { name: 'with false', discard: false, errorName: 'HandlerNotRegistered' },
      {
        name: 'with a function that does not match the message',
        discard: ({ $name }) => $name === 'another-message',
        errorName: 'HandlerNotRegistered'
      },
      {
        name: 'with a function that returns something truthy other than true',
        discard: (() => 'yes') as unknown as () => boolean,
        errorName: 'HandlerNotRegistered'
      },
      {
        name: 'with a function that throws',
        discard: () => {
          throw new TypeError('Cannot read the message')
        },
        errorName: 'TypeError'
      }
    ]

    describe.each(cases)('$name', ({ discard, errorName }) => {
      let result: Awaited<ReturnType<typeof settle>>

      beforeAll(async () => {
        result = await settle(new TestCommand2(), configuration =>
          configuration.withUnhandledMessages({ discard })
        )
      })

      it('should retry and then dead-letter the message', () => {
        expect(result.returns).toEqual(MAX_ATTEMPTS - 1)
        expect(result.failure?.error.name).toEqual(errorName)
        expect(result.deleted).toEqual(false)
      })
    })
  })

  describe('when a handled message fails and unhandled messages are discarded', () => {
    let result: Awaited<ReturnType<typeof settle>>

    beforeAll(async () => {
      result = await settle(new TestCommand(), configuration =>
        configuration.withUnhandledMessages({ discard: true }).withHandler(
          handlerFor(TestCommand, async () => {
            throw new Error('Handler failed')
          })
        )
      )
    })

    it('should still dead-letter it', () => {
      expect(result.failure?.error.message).toEqual('Handler failed')
      expect(result.deleted).toEqual(false)
    })
  })

  describe('when middleware catches the error', () => {
    const errors: unknown[] = []
    let result: Awaited<ReturnType<typeof settle>>

    beforeAll(async () => {
      result = await settle(new TestCommand2(), configuration =>
        configuration.withMiddleware({
          incoming: async (_, next) => {
            try {
              await next()
            } catch (error) {
              errors.push(error)
            }
          }
        })
      )
    })

    it('should get a HandlerNotRegistered', () => {
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBeInstanceOf(HandlerNotRegistered)
    })

    it('should delete the message, as for any error middleware catches', () => {
      expect(result.deleted).toEqual(true)
    })
  })

  describe("when a workflow's when handler matches no instance", () => {
    let result: Awaited<ReturnType<typeof settle>>

    beforeAll(async () => {
      result = await settle(new TestCommand2(), configuration =>
        configuration
          .withMessageTypes(unmatchedWorkflowTypes)
          .withWorkflow(UnmatchedWorkflow)
      )
    })

    it('should delete the message, since the workflow handles it', () => {
      expect(result.deleted).toEqual(true)
      expect(result.returns).toEqual(0)
      expect(result.queue.deadLetterQueueDepth).toEqual(0)
    })
  })
})
