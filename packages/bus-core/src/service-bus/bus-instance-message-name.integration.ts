import { Command, defineCommand, Message } from '@node-ts/bus-messages'
import { once } from 'node:events'
import { Mock } from 'typemoq'
import { HandlerContext, handlerFor, MessageNameMismatch } from '../handler'
import { Logger } from '../logger'
import { MessageFailure } from '../recoverability'
import {
  messageTypesFor,
  RecordingInMemoryQueue,
  TestCommand,
  TestMismatchedCommand
} from '../test'
import { InMemoryMessage, TransportMessage } from '../transport'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'

/**
 * A command with no `NAME` of its own. A handler can't be registered for it, but its messages can be sent.
 */
class InheritsNameCommand extends TestCommand {
  $name = '@node-ts/bus-core/inherits-name-command'
}

const DefinedCommand = defineCommand('@node-ts/bus-core/defined-command')()
const silentLogger = () => Mock.ofType<Logger>().object

describe('BusInstance', () => {
  describe('when the static NAME of a message class is not its $name', () => {
    describe('and a message of it is sent outside a handler', () => {
      let bus: BusInstance
      let dispatched: Message[]

      beforeAll(async () => {
        dispatched = []
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withTransport(
            new RecordingInMemoryQueue(message => dispatched.push(message))
          )
          .asSendOnly()
          .build()
        await bus.initialize()
      })

      afterAll(async () => bus.dispose())

      it('should reject send() with MessageNameMismatch', async () => {
        await expect(
          bus.send(new TestMismatchedCommand())
        ).rejects.toBeInstanceOf(MessageNameMismatch)
      })

      it('should reject publish() with MessageNameMismatch', async () => {
        await expect(
          bus.publish(new TestMismatchedCommand())
        ).rejects.toBeInstanceOf(MessageNameMismatch)
      })

      it('should send nothing to the transport', () => {
        expect(dispatched).toEqual([])
      })
    })

    describe.each<[string, (ctx: HandlerContext) => Promise<void>]>([
      ['sent', async ctx => ctx.send(new TestMismatchedCommand())],
      ['replied with', async ctx => ctx.reply(new TestMismatchedCommand())]
    ])('and a message of it is %s by a handler', (_, dispatch) => {
      const settlements: string[] = []
      let bus: BusInstance
      let queue: RecordingInMemoryQueue
      let failure: MessageFailure
      let failedMessage: TransportMessage<InMemoryMessage>

      beforeAll(async () => {
        queue = new RecordingInMemoryQueue(() => undefined)
        queue.settled.on('deleted', () => settlements.push('deleted'))
        queue.settled.on('returned', () => settlements.push('returned'))
        const failed = once(queue.settled, 'failed')
        bus = Bus.configure()
          .withLogger(silentLogger)
          .withMessageTypes(messageTypesFor(TestCommand))
          .withTransport(queue)
          .withHandler(
            handlerFor(TestCommand, async (_, __, ctx) => dispatch(ctx))
          )
          .build()
        await bus.initialize()
        await bus.start()
        await bus.send(new TestCommand())
        ;[failedMessage, failure] = (await failed) as [
          TransportMessage<InMemoryMessage>,
          MessageFailure
        ]
      })

      afterAll(async () => bus.dispose())

      it('should dead-letter the message being handled on its first failure', () => {
        expect(failedMessage.domainMessage.$name).toEqual(TestCommand.NAME)
        expect(failure.failedAttempts).toEqual(1)
        expect(queue.deadLetterQueueDepth).toEqual(1)
      })

      it('should record why it failed', () => {
        expect(failure.error.name).toEqual(MessageNameMismatch.name)
        expect(failure.error.message).toContain(TestMismatchedCommand.NAME)
      })

      it('should not delete it or retry it', () => {
        expect(settlements).toEqual([])
      })
    })
  })

  describe('when a message has no static NAME that differs from its $name', () => {
    const dispatched: string[] = []
    let bus: BusInstance

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(silentLogger)
        .withTransport(
          new RecordingInMemoryQueue(message => dispatched.push(message.$name))
        )
        .asSendOnly()
        .build()
      await bus.initialize()
      const plainCommand: Command = { $name: 'plain-command', $version: 0 }
      await bus.send(new TestCommand())
      await bus.send(DefinedCommand())
      await bus.send(plainCommand)
      await bus.send(new InheritsNameCommand())
    })

    afterAll(async () => bus.dispose())

    it('should send it', () => {
      expect(dispatched).toEqual([
        TestCommand.NAME,
        DefinedCommand.NAME,
        'plain-command',
        '@node-ts/bus-core/inherits-name-command'
      ])
    })
  })
})
