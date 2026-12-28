import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { HandlerContext, handlerFor } from '../handler'
import { Logger } from '../logger'
import { OutgoingMessage } from '../outgoing-message'
import { DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS } from '../outgoing-message/outgoing-message-dispatcher-options'
import {
  messageTypesFor,
  RecordingInMemoryQueue,
  TestCommand,
  TestCommand2,
  TestDefinedCommand,
  TestEvent,
  TestEvent2,
  testMessageTypes
} from '../test'
import { TransportOutgoingMessage, TransportSendOptions } from '../transport'
import {
  defineWorkflow,
  InMemoryPersistence,
  PersistenceTransaction,
  WorkflowState
} from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'

jest.setTimeout(20_000)

const { sendTimeoutMs } = DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS

const WITHOUT_LIMIT = { headers: {} }
const WITH_LIMIT = { headers: {}, timeoutMs: sendTimeoutMs }

const silentLogger = () => Mock.ofType<Logger>().object

class SendTimeoutWorkflowState extends WorkflowState {
  static NAME = 'SendTimeoutWorkflowState'
  $name = SendTimeoutWorkflowState.NAME
  started: boolean
}

/**
 * An in-memory queue that records the options of every message it's asked to send, by the message's name, and of every
 * check of them. It can fail the next reply, like a broker that's briefly unavailable.
 */
class OptionsRecordingQueue extends RecordingInMemoryQueue {
  readonly sent = new Map<string, TransportSendOptions | undefined>()
  readonly checked: TransportOutgoingMessage[] = []
  readonly sends = new EventEmitter()
  failNextReply = false

  constructor() {
    super(
      (message, _attributes, sendOptions) => {
        this.sent.set(message.$name, sendOptions)
        this.sends.emit(message.$name)
      },
      { receiveTimeoutMs: 50 }
    )
  }

  assertSendable(outgoing: TransportOutgoingMessage): void {
    this.checked.push(outgoing)
    super.assertSendable(outgoing)
  }

  async sendToAddress(
    address: string,
    message: Message,
    messageOptions?: MessageAttributes,
    sendOptions?: TransportSendOptions
  ): Promise<void> {
    if (this.failNextReply) {
      this.failNextReply = false
      throw new Error('Broker unavailable')
    }
    await super.sendToAddress(address, message, messageOptions, sendOptions)
  }
}

/**
 * An in-memory persistence that records the outgoing messages it's given to store
 */
class StoreRecordingPersistence extends InMemoryPersistence {
  readonly stored: OutgoingMessage[] = []

  async storeOutgoingMessages(messages: OutgoingMessage[]): Promise<string[]> {
    this.stored.push(...messages)
    return super.storeOutgoingMessages(messages)
  }

  async beginTransaction(): Promise<PersistenceTransaction> {
    const transaction = await super.beginTransaction()
    return {
      ...transaction,
      storeOutgoingMessages: async messages => {
        this.stored.push(...messages)
        return transaction.storeOutgoingMessages(messages)
      }
    }
  }
}

const sendPublishAndReply = async (ctx: HandlerContext): Promise<void> => {
  await ctx.send(new TestCommand2())
  await ctx.publish(new TestEvent())
  await ctx.reply(new TestEvent2())
}

/**
 * Starts a bus with a handler of `TestCommand` and a workflow started by `TestDefinedCommand`, which both send a
 * `TestCommand2`, publish a `TestEvent` and reply with a `TestEvent2`
 */
const startBus = async (
  queue: OptionsRecordingQueue,
  configure: (configuration: BusConfiguration) => BusConfiguration = c => c
): Promise<BusInstance> => {
  const bus = configure(
    Bus.configure()
      .withLogger(silentLogger)
      .withMessageTypes(
        testMessageTypes,
        messageTypesFor(SendTimeoutWorkflowState)
      )
      .withTransport(queue)
      .withHandler(
        handlerFor(TestCommand, async (_command, _attributes, ctx) =>
          sendPublishAndReply(ctx)
        )
      )
      .withWorkflow(
        defineWorkflow(SendTimeoutWorkflowState).startedBy(
          TestDefinedCommand,
          async (_command, _state, ctx) => {
            await sendPublishAndReply(ctx)
            return { started: true }
          }
        )
      )
  ).build()
  await bus.initialize()
  await bus.start()
  return bus
}

describe('BusInstance send timeout', () => {
  describe('when messages are sent without the outbox', () => {
    const queue = new OptionsRecordingQueue()
    let bus: BusInstance

    beforeAll(async () => {
      bus = await startBus(queue)
    })

    afterAll(async () => bus.dispose())

    describe.each([
      ['a handler', new TestCommand()],
      ['a workflow', TestDefinedCommand({ orderId: '1', placedAt: new Date() })]
    ])('from %s', (_sender, command) => {
      beforeAll(async () => {
        queue.sent.clear()
        await bus.send(command)
        await queue.idle()
      })

      it('should not limit how long the transport takes to send, publish or reply', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITHOUT_LIMIT)
        expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITHOUT_LIMIT)
        expect(queue.sent.get(TestEvent2.NAME)).toStrictEqual(WITHOUT_LIMIT)
      })
    })

    describe('from outside a handler', () => {
      beforeAll(async () => {
        queue.sent.clear()
        await bus.send(new TestCommand2())
        await bus.publish(new TestEvent())
      })

      it('should not limit how long the transport takes', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITHOUT_LIMIT)
        expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITHOUT_LIMIT)
      })
    })

    describe('with a delay', () => {
      beforeAll(async () => {
        queue.sent.clear()
        const sent = Promise.all([
          once(queue.sends, TestCommand2.NAME),
          once(queue.sends, TestEvent.NAME)
        ])
        await bus.send(new TestCommand2(), { deliverAfter: 10 })
        await bus.publish(new TestEvent(), { deliverAfter: 10 })
        await sent
      })

      it('should pass the transport how long the dispatcher waits', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITH_LIMIT)
        expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITH_LIMIT)
      })
    })
  })

  describe('when messages are sent from a send-only bus', () => {
    const queue = new OptionsRecordingQueue()
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(silentLogger)
        .withTransport(queue)
        .asSendOnly()
        .build()
      await bus.initialize()
      await bus.send(new TestCommand2())
      await bus.publish(new TestEvent())
    })

    afterAll(async () => bus.dispose())

    it('should not limit how long the transport takes', () => {
      expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITHOUT_LIMIT)
      expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITHOUT_LIMIT)
    })
  })

  describe('when messages are sent with withOutbox()', () => {
    const queue = new OptionsRecordingQueue()
    const persistence = new StoreRecordingPersistence()
    const outgoingContexts: object[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = await startBus(queue, configuration =>
        configuration
          .withPersistence(persistence)
          .withOutbox()
          .withMiddleware({
            outgoing: async (context, next) => {
              await next()
              outgoingContexts.push({ ...context })
            }
          })
      )
    })

    afterAll(async () => bus.dispose())

    describe.each([
      ['a handler', new TestCommand()],
      ['a workflow', TestDefinedCommand({ orderId: '1', placedAt: new Date() })]
    ])('from %s', (_sender, command) => {
      beforeAll(async () => {
        queue.sent.clear()
        queue.checked.length = 0
        persistence.stored.length = 0
        outgoingContexts.length = 0
        await bus.send(command)
        await queue.idle()
      })

      it('should pass the transport how long the bus waits to send, publish and reply', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITH_LIMIT)
        expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITH_LIMIT)
        expect(queue.sent.get(TestEvent2.NAME)).toStrictEqual(WITH_LIMIT)
      })

      it('should not show it to outgoing middleware', () => {
        // The command sent to the bus, and the three messages sent when it was handled
        expect(outgoingContexts).toHaveLength(4)
        outgoingContexts.forEach(context =>
          expect(context).not.toHaveProperty('timeoutMs')
        )
      })

      it('should not pass it to assertSendable', () => {
        expect(queue.checked).toHaveLength(4)
        queue.checked.forEach(outgoing =>
          expect(outgoing).not.toHaveProperty('timeoutMs')
        )
      })

      it('should not store it with the messages', () => {
        expect(persistence.stored).toHaveLength(3)
        expect(JSON.stringify(persistence.stored)).not.toContain('timeoutMs')
      })
    })

    describe('from bus.transaction()', () => {
      beforeAll(async () => {
        queue.sent.clear()
        await bus.transaction(async ctx => {
          await ctx.send(new TestCommand2())
          await ctx.publish(new TestEvent())
        })
      })

      it('should pass the transport how long the bus waits', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITH_LIMIT)
        expect(queue.sent.get(TestEvent.NAME)).toStrictEqual(WITH_LIMIT)
      })
    })

    describe('from outside a handler and bus.transaction()', () => {
      beforeAll(async () => {
        queue.sent.clear()
        await bus.send(new TestCommand2())
      })

      it('should not limit how long the transport takes, since the message is not stored', () => {
        expect(queue.sent.get(TestCommand2.NAME)).toStrictEqual(WITHOUT_LIMIT)
      })
    })

    describe('and a reply is sent by the dispatcher, after it failed to send at first', () => {
      beforeAll(async () => {
        queue.sent.clear()
        queue.failNextReply = true
        const replied = once(queue.sends, TestEvent2.NAME)
        await bus.send(new TestCommand())
        await replied
      })

      it('should pass the transport how long the dispatcher waits', () => {
        expect(queue.sent.get(TestEvent2.NAME)).toStrictEqual(WITH_LIMIT)
      })
    })
  })
})
