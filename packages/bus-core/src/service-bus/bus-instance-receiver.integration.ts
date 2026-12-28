import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { It, Mock, Times } from 'typemoq'
import {
  HandlerDispatchRejected,
  handlerFor,
  HandlerNotRegistered
} from '../handler'
import { Logger } from '../logger'
import {
  ReceivedBatch,
  ReceivedMessageFailure,
  ReceivedMessageReturnedToQueue,
  Receiver
} from '../receiver'
import {
  deadLetter,
  MessageFailure,
  RecoverabilityPolicy,
  retry
} from '../recoverability'
import { MessageSerializer } from '../serialization'
import {
  HandleChecker,
  TestCommand,
  TestCommand2,
  TestEvent,
  testMessageTypes
} from '../test'
import { TestCommand3 } from '../test/test-command-3'
import {
  InMemoryQueue,
  MessageNotSendable,
  TransportMessage
} from '../transport'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'
import { InvalidOperation } from './error'

const emptyAttributes: MessageAttributes = {
  attributes: {},
  stickyAttributes: {}
}

class PassthroughReceiver implements Receiver<
  Message,
  TransportMessage<unknown>
> {
  async receive(
    receivedMessage: Message | Message[],
    _messageSerializer: MessageSerializer
  ): Promise<TransportMessage<unknown> | TransportMessage<unknown>[]> {
    const toSend = Array.isArray(receivedMessage)
      ? receivedMessage
      : [receivedMessage]
    return toSend.map((domainMessage, index) => ({
      id: index.toString(),
      attributes: emptyAttributes,
      domainMessage,
      raw: domainMessage,
      failedAttempts: 0
    }))
  }
}

interface BatchResult {
  failures: { id: string | undefined; error: Error }[]
}

class BatchResultReceiver
  extends PassthroughReceiver
  implements Receiver<Message, TransportMessage<unknown>, BatchResult>
{
  toReceiveResult(failures: ReceivedMessageFailure[]): BatchResult {
    return {
      failures: failures.map(({ message, error }) => ({
        id: message.id,
        error
      }))
    }
  }
}

class ThrowingResultReceiver
  extends PassthroughReceiver
  implements Receiver<Message, TransportMessage<unknown>>
{
  toReceiveResult(): never {
    throw new InvalidOperation('Batch rejected by receiver')
  }
}

/**
 * For a host that retries the whole batch when any message fails, so handled messages have to be deleted first
 */
class DeleteHandledReceiver
  extends PassthroughReceiver
  implements Receiver<Message, TransportMessage<unknown>>
{
  async toReceiveResult(
    failures: ReceivedMessageFailure[],
    batch: ReceivedBatch
  ): Promise<void> {
    await batch.deleteMessages(batch.handled)
    throw failures[0].error
  }
}

/**
 * Wrongly deletes the messages that failed, which are still to be retried
 */
class DeleteFailedReceiver
  extends PassthroughReceiver
  implements Receiver<Message, TransportMessage<unknown>>
{
  async toReceiveResult(
    failures: ReceivedMessageFailure[],
    batch: ReceivedBatch
  ): Promise<void> {
    const failed = failures.map(({ message }) => message)
    // Adding to the list the bus passed doesn't make a message count as handled
    batch.handled.push(...failed)
    await batch.deleteMessages(batch.handled)
    throw failures[0].error
  }
}

/**
 * Can't read any `TestCommand2`, and gives a wrapping receiver's worst case: it reads the name of each message that
 * failed, then asks for them to be deleted
 */
class UnreadableMessageReceiver
  extends PassthroughReceiver
  implements Receiver<Message, TransportMessage<unknown>, string[]>
{
  static readonly readError = new Error('Message is not JSON')

  async receive(
    receivedMessage: Message | Message[],
    messageSerializer: MessageSerializer
  ): Promise<TransportMessage<unknown>[]> {
    const messages = (await super.receive(
      receivedMessage,
      messageSerializer
    )) as TransportMessage<unknown>[]
    return messages.map(message =>
      message.domainMessage.$name === TestCommand2.NAME
        ? {
            ...message,
            domainMessage: { $name: 'unreadable', $version: 0 },
            readError: UnreadableMessageReceiver.readError
          }
        : message
    )
  }

  async toReceiveResult(
    failures: ReceivedMessageFailure[],
    batch: ReceivedBatch
  ): Promise<string[]> {
    await batch.deleteMessages(failures.map(({ message }) => message))
    return failures.map(
      ({ message, error }) => `${message.domainMessage.$name}: ${error.message}`
    )
  }
}

const RETRY_DELAY = 1_000

const buildBus = async (
  receiver: Receiver,
  checker: HandleChecker,
  queue: InMemoryQueue,
  recoverability: RecoverabilityPolicy = () => retry(RETRY_DELAY),
  logger: Logger = Mock.ofType<Logger>().object
): Promise<BusInstance> => {
  const bus: BusInstance = Bus.configure()
    .withMessageTypes(testMessageTypes)
    .withReceiver(receiver)
    .withRecoverability(recoverability)
    .withHandler(
      handlerFor(TestCommand, (command: TestCommand, attributes) =>
        checker.check(command, attributes)
      )
    )
    .withHandler(
      handlerFor(TestEvent, () => {
        throw new Error()
      })
    )
    .withHandler(
      handlerFor(TestCommand3, async () => {
        await bus.returnMessage()
      })
    )
    .withTransport(queue)
    .withLogger(() => logger)
    .build()
  await bus.initialize()
  return bus
}

describe('BusInstance Receiver', () => {
  describe('when configuring Bus with a Receiver', () => {
    let bus: BusInstance
    const checker = Mock.ofType<HandleChecker>()
    const queue = Mock.ofType<InMemoryQueue>()

    beforeAll(async () => {
      bus = await buildBus(
        new PassthroughReceiver(),
        checker.object,
        queue.object
      )
    })

    afterAll(async () => {
      await bus.dispose()
    })

    describe('and bus.start() is called', () => {
      it('should throw an InvalidOperationError', async () => {
        await expect(bus.start()).rejects.toBeInstanceOf(InvalidOperation)
      })
    })

    describe('and a message is passed through to bus.receive()', () => {
      const command = new TestCommand()

      beforeAll(async () => {
        checker.reset()
        queue.reset()
        await bus.receive(command)
      })

      it('should dispatch to handlers', () => {
        checker.verify(
          c =>
            c.check(
              It.isObjectWith<Message>({ $name: TestCommand.NAME }),
              emptyAttributes
            ),
          Times.once()
        )
      })

      it('should not call delete message, as the receiver implementation should handle it', () => {
        queue.verify(q => q.deleteMessage(It.isAny()), Times.never())
      })
    })

    describe('and an error is thrown when receiving a message', () => {
      let result: Promise<unknown>

      beforeAll(async () => {
        queue.reset()
        result = bus.receive(new TestEvent())
        result.catch(() => undefined)
      })

      it('should re-throw the error so the receiver host can retry the message', async () => {
        await expect(result).rejects.toThrow()
      })

      it('should return the message to the transport with the delay from the policy', () => {
        queue.verify(
          q => q.returnMessage(It.isAny(), RETRY_DELAY),
          Times.once()
        )
      })
    })

    describe('and a handler returns the message to the queue', () => {
      let result: Promise<unknown>

      beforeAll(async () => {
        queue.reset()
        result = bus.receive(new TestCommand3())
        result.catch(() => undefined)
      })

      it('should reject so the receiver host does not delete the message', async () => {
        await expect(result).rejects.toBeInstanceOf(
          ReceivedMessageReturnedToQueue
        )
      })

      it('should return the message to the transport', () => {
        queue.verify(
          q => q.returnMessage(It.isAny(), RETRY_DELAY),
          Times.once()
        )
      })
    })

    describe('and a batch of messages are passed through to bus.receive()', () => {
      const commands = Array(10)
        .fill(undefined)
        .map(() => new TestCommand())

      beforeAll(async () => {
        checker.reset()
        await bus.receive(commands)
      })

      it('should dispatch all commands to handlers', () => {
        checker.verify(
          c =>
            c.check(
              It.isObjectWith<Message>({ $name: TestCommand.NAME }),
              emptyAttributes
            ),
          Times.exactly(commands.length)
        )
      })
    })
  })

  describe('when configuring Bus with a Receiver that reports batch results', () => {
    let bus: BusInstance
    const checker = Mock.ofType<HandleChecker>()
    const queue = Mock.ofType<InMemoryQueue>()

    beforeAll(async () => {
      bus = await buildBus(
        new BatchResultReceiver(),
        checker.object,
        queue.object
      )
    })

    afterAll(async () => {
      await bus.dispose()
    })

    describe('and a batch with failing, returned, succeeding and unhandled messages is received', () => {
      const commands = [new TestCommand(), new TestCommand()]
      let result: BatchResult

      beforeAll(async () => {
        checker.reset()
        queue.reset()
        result = await bus.receive<BatchResult>([
          commands[0],
          new TestEvent(),
          new TestCommand2(),
          new TestCommand3(),
          commands[1]
        ])
      })

      it('should dispatch the other messages despite the failure', () => {
        checker.verify(
          c =>
            c.check(
              It.isObjectWith<Message>({ $name: TestCommand.NAME }),
              emptyAttributes
            ),
          Times.exactly(commands.length)
        )
      })

      it('should report the failed, unhandled and returned messages', () => {
        expect(result.failures.map(f => f.id)).toEqual(['1', '2', '3'])
      })

      it('should report the unhandled message with a HandlerNotRegistered error', () => {
        expect(result.failures[1].error).toBeInstanceOf(HandlerNotRegistered)
      })

      it('should report the returned message with a ReceivedMessageReturnedToQueue error', () => {
        expect(result.failures[2].error).toBeInstanceOf(
          ReceivedMessageReturnedToQueue
        )
      })

      it('should not delete messages, as the receiver host should handle it', () => {
        queue.verify(q => q.deleteMessage(It.isAny()), Times.never())
      })

      it('should return the failed, unhandled and returned messages to the transport', () => {
        queue.verify(
          q => q.returnMessage(It.isAny(), RETRY_DELAY),
          Times.exactly(3)
        )
      })
    })

    describe('and all messages in a batch succeed', () => {
      let result: BatchResult

      beforeAll(async () => {
        result = await bus.receive<BatchResult>([
          new TestCommand(),
          new TestCommand()
        ])
      })

      it('should return the receiver result with no failures', () => {
        expect(result).toEqual({ failures: [] })
      })
    })
  })

  describe('when configuring Bus with a Receiver and a policy that dead-letters', () => {
    let bus: BusInstance
    const queue = Mock.ofType<InMemoryQueue>()

    beforeAll(async () => {
      bus = await buildBus(
        new BatchResultReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object,
        () => deadLetter()
      )
    })

    afterAll(async () => {
      await bus.dispose()
    })

    describe('and a message fails', () => {
      let result: BatchResult

      beforeAll(async () => {
        queue.reset()
        result = await bus.receive<BatchResult>([new TestEvent()])
      })

      it('should move it to the dead letter queue with its failure metadata', () => {
        queue.verify(
          q =>
            q.fail(
              It.isAny(),
              It.is<MessageFailure>(
                failure =>
                  failure.failedAttempts === 1 && failure.error.name === 'Error'
              )
            ),
          Times.once()
        )
      })

      it('should not return it to the transport', () => {
        queue.verify(
          q => q.returnMessage(It.isAny(), It.isAny()),
          Times.never()
        )
      })

      it('should report it to the receiver host as handled, so the host deletes it', () => {
        expect(result).toEqual({ failures: [] })
      })
    })
  })

  describe('when configuring Bus with a Receiver and a handler fails the message and then throws', () => {
    let bus: BusInstance
    const queue = Mock.ofType<InMemoryQueue>()
    let result: BatchResult

    beforeAll(async () => {
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withReceiver(new BatchResultReceiver())
        .withHandler(
          handlerFor(TestCommand, async (_message, _attributes, ctx) => {
            await ctx.failMessage()
            throw new Error('Thrown after failing the message')
          })
        )
        .withTransport(queue.object)
        .withLogger(() => Mock.ofType<Logger>().object)
        .build()
      await bus.initialize()
      result = await bus.receive<BatchResult>([new TestCommand()])
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should move it to the dead letter queue without consulting the policy', () => {
      queue.verify(
        q =>
          q.fail(
            It.isAny(),
            It.is<MessageFailure>(
              failure =>
                failure.error.message === 'Thrown after failing the message'
            )
          ),
        Times.once()
      )
      queue.verify(q => q.returnMessage(It.isAny(), It.isAny()), Times.never())
    })

    it('should report it to the receiver host as handled', () => {
      expect(result).toEqual({ failures: [] })
    })
  })

  describe('when configuring Bus with a Receiver that deletes the handled messages of a failed batch', () => {
    let bus: BusInstance
    const queue = Mock.ofType<InMemoryQueue>()
    const logger = Mock.ofType<Logger>()
    // Handled, dead-lettered, returned and handled
    const batch = [
      new TestCommand(),
      new TestEvent(),
      new TestCommand3(),
      new TestCommand()
    ]

    beforeAll(async () => {
      bus = await buildBus(
        new DeleteHandledReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object,
        ({ message }) =>
          (message as Message).$name === TestEvent.NAME
            ? deadLetter()
            : retry(RETRY_DELAY),
        logger.object
      )
    })

    afterAll(async () => {
      await bus.dispose()
    })

    describe('and a batch with handled, dead-lettered and returned messages is received', () => {
      let result: Promise<unknown>
      const deletedIds: (string | undefined)[] = []

      beforeAll(async () => {
        queue.reset()
        queue
          .setup(q => q.deleteMessage(It.isAny()))
          .callback((message: TransportMessage<unknown>) =>
            deletedIds.push(message.id)
          )
          .returns(async () => undefined)
        result = bus.receive(batch)
        await result.catch(() => undefined)
      })

      it('should delete only the handled messages', () => {
        expect(deletedIds).toEqual(['0', '3'])
      })

      it('should reject with the error of the failed message', async () => {
        await expect(result).rejects.toBeInstanceOf(
          ReceivedMessageReturnedToQueue
        )
      })
    })

    describe('and a handled message cannot be deleted', () => {
      let result: Promise<unknown>
      const deletedIds: (string | undefined)[] = []

      beforeAll(async () => {
        queue.reset()
        logger.reset()
        queue
          .setup(q => q.deleteMessage(It.isAny()))
          .returns(async message => {
            if (message.id === '0') {
              throw new Error('Receipt handle has expired')
            }
            deletedIds.push(message.id)
          })
        result = bus.receive(batch)
        await result.catch(() => undefined)
      })

      it('should still delete the others', () => {
        expect(deletedIds).toEqual(['3'])
      })

      it('should log the failed delete', () => {
        logger.verify(
          l =>
            l.error(
              'Failed to delete handled message, so it may be handled again',
              It.isObjectWith({ id: '0' })
            ),
          Times.once()
        )
      })

      it('should reject with the error of the failed message', async () => {
        await expect(result).rejects.toBeInstanceOf(
          ReceivedMessageReturnedToQueue
        )
      })
    })
  })

  describe('when configuring Bus with a Receiver that deletes messages that failed', () => {
    let bus: BusInstance
    const queue = Mock.ofType<InMemoryQueue>()
    const logger = Mock.ofType<Logger>()
    const deletedIds: (string | undefined)[] = []
    let result: Promise<unknown>

    beforeAll(async () => {
      bus = await buildBus(
        new DeleteFailedReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object,
        undefined,
        logger.object
      )
      queue
        .setup(q => q.deleteMessage(It.isAny()))
        .returns(async message => {
          deletedIds.push(message.id)
        })
      result = bus.receive([new TestCommand(), new TestCommand3()])
      await result.catch(() => undefined)
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should only delete the handled message, so the failed one is retried', () => {
      expect(deletedIds).toEqual(['0'])
    })

    it('should log the message it did not delete', () => {
      logger.verify(
        l =>
          l.error(
            "Receiver asked to delete a message that wasn't handled, so it was kept. Only pass messages from batch.handled to deleteMessages().",
            It.isObjectWith({ id: '1', messageName: TestCommand3.NAME })
          ),
        Times.once()
      )
    })

    it('should reject with the error of the failed message', async () => {
      await expect(result).rejects.toBeInstanceOf(
        ReceivedMessageReturnedToQueue
      )
    })
  })

  describe('when configuring Bus with a Receiver that cannot read a message', () => {
    let bus: BusInstance
    const checker = Mock.ofType<HandleChecker>()
    const queue = Mock.ofType<InMemoryQueue>()
    const logger = Mock.ofType<Logger>()
    const policy = Mock.ofType<RecoverabilityPolicy>()
    let result: string[]

    beforeAll(async () => {
      bus = await buildBus(
        new UnreadableMessageReceiver(),
        checker.object,
        queue.object,
        policy.object,
        logger.object
      )
      result = await bus.receive<string[]>([
        new TestCommand(),
        new TestCommand2(),
        new TestCommand()
      ])
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should handle the other messages', () => {
      checker.verify(c => c.check(It.isAny(), It.isAny()), Times.exactly(2))
    })

    it('should report only that message, with why it could not be read', () => {
      expect(result).toEqual(['unreadable: Message is not JSON'])
    })

    it('should leave it on the queue without consulting the policy', () => {
      policy.verify(p => p(It.isAny()), Times.never())
      queue.verify(q => q.returnMessage(It.isAny(), It.isAny()), Times.never())
      queue.verify(q => q.fail(It.isAny(), It.isAny()), Times.never())
    })

    it('should log and keep it when the receiver asks to delete it', () => {
      queue.verify(q => q.deleteMessage(It.isAny()), Times.never())
      logger.verify(
        l =>
          l.error(
            "Receiver asked to delete a message that wasn't handled, so it was kept. Only pass messages from batch.handled to deleteMessages().",
            It.isObjectWith({ id: '1', messageName: 'unreadable' })
          ),
        Times.once()
      )
    })
  })

  describe('when configuring Bus with a Receiver whose result hook throws', () => {
    let bus: BusInstance
    let result: Promise<unknown>

    beforeAll(async () => {
      bus = await buildBus(
        new ThrowingResultReceiver(),
        Mock.ofType<HandleChecker>().object,
        Mock.ofType<InMemoryQueue>().object
      )
      result = bus.receive([new TestCommand()])
      result.catch(() => undefined)
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should reject with the error from the hook', async () => {
      await expect(result).rejects.toThrow('Batch rejected by receiver')
    })
  })

  describe('when configuring Bus with a Receiver and a batch larger than its concurrency', () => {
    const CONCURRENCY = 2
    const BATCH_SIZE = 5
    let bus: BusInstance
    let handling = 0
    let mostHandledAtOnce = 0
    let handled = 0

    beforeAll(async () => {
      const isFullyUsed = Promise.withResolvers<void>()
      bus = Bus.configure()
        .withMessageTypes(testMessageTypes)
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(Mock.ofType<InMemoryQueue>().object)
        .withReceiver(new PassthroughReceiver())
        .withConcurrency(CONCURRENCY)
        .withHandler(
          handlerFor(TestCommand, async () => {
            handling++
            mostHandledAtOnce = Math.max(mostHandledAtOnce, handling)
            if (handling === CONCURRENCY) {
              isFullyUsed.resolve()
            }
            await isFullyUsed.promise
            // Lets any other message of the batch that isn't held back reach its handler
            await new Promise(resolve => setImmediate(resolve))
            handling--
            handled++
          })
        )
        .build()
      await bus.initialize()
      await bus.receive(
        Array.from({ length: BATCH_SIZE }, () => new TestCommand())
      )
    })

    afterAll(async () => bus.dispose())

    it('should handle as many messages at once as its concurrency, and no more', () => {
      expect(mostHandledAtOnce).toEqual(CONCURRENCY)
    })

    it('should handle the whole batch', () => {
      expect(handled).toEqual(BATCH_SIZE)
    })
  })

  describe('when configuring Bus with a Receiver and a message is retried', () => {
    let bus: BusInstance
    const logger = Mock.ofType<Logger>()

    beforeAll(async () => {
      bus = await buildBus(
        new PassthroughReceiver(),
        Mock.ofType<HandleChecker>().object,
        Mock.ofType<InMemoryQueue>().object,
        undefined,
        logger.object
      )
      await bus.receive(new TestEvent()).catch(() => undefined)
    })

    afterAll(async () => bus.dispose())

    it('should log the error of the handler once, and not as a failure of the bus too', () => {
      logger.verify(l => l.error(It.isAny(), It.isAny()), Times.once())
      logger.verify(
        l => l.error('Message was unsuccessfully handled', It.isAny()),
        Times.once()
      )
    })
  })

  describe('when configuring Bus with a Receiver and a transport that fails to return a message', () => {
    let bus: BusInstance
    let error: unknown
    const logger = Mock.ofType<Logger>()
    const queue = Mock.ofType<InMemoryQueue>()

    beforeAll(async () => {
      queue
        .setup(q => q.returnMessage(It.isAny(), It.isAny()))
        .returns(async () => {
          throw new Error('Broker unavailable')
        })
      bus = await buildBus(
        new PassthroughReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object,
        undefined,
        logger.object
      )
      error = await bus.receive(new TestEvent()).catch((e: unknown) => e)
    })

    afterAll(async () => bus.dispose())

    it('should still reject with the handling error, so the host retries the message', () => {
      expect(error).toBeInstanceOf(HandlerDispatchRejected)
    })

    it('should log the error of the transport', () => {
      logger.verify(
        l =>
          l.error(
            'Failed to return received message to the queue',
            It.is<{ error: Error }>(
              ({ error: logged }) => logged.message === 'Broker unavailable'
            )
          ),
        Times.once()
      )
    })

    it('should try once, and not dead-letter the message', () => {
      queue.verify(q => q.returnMessage(It.isAny(), It.isAny()), Times.once())
      queue.verify(q => q.fail(It.isAny(), It.isAny()), Times.never())
    })
  })

  describe('when configuring Bus with a Receiver and a broker that would refuse the retry of a message however often it is tried', () => {
    let bus: BusInstance
    let received: Promise<unknown>
    const queue = Mock.ofType<InMemoryQueue>()

    beforeAll(async () => {
      queue
        .setup(q => q.returnMessage(It.isAny(), It.isAny()))
        .returns(async () => {
          throw new MessageNotSendable(
            TestEvent.NAME,
            'InMemoryQueue',
            'its headers leave no room to count another attempt'
          )
        })
      bus = await buildBus(
        new PassthroughReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object
      )
      received = bus.receive(new TestEvent())
      await received.catch(() => undefined)
    })

    afterAll(async () => bus.dispose())

    it('should dead-letter it with the error of its handler', () => {
      queue.verify(
        q =>
          q.fail(
            It.isAny(),
            It.is<MessageFailure>(
              ({ error }) => error.name !== MessageNotSendable.name
            )
          ),
        Times.once()
      )
    })

    it('should report it to the receiver host as handled, so the host deletes it', async () => {
      await expect(received).resolves.toBeUndefined()
    })
  })

  describe('when configuring Bus with a Receiver and a transport that fails to dead-letter a message', () => {
    let bus: BusInstance
    let error: unknown
    const queue = Mock.ofType<InMemoryQueue>()
    const transportError = new Error('Broker unavailable')

    beforeAll(async () => {
      queue
        .setup(q => q.fail(It.isAny(), It.isAny()))
        .returns(async () => {
          throw transportError
        })
      bus = await buildBus(
        new PassthroughReceiver(),
        Mock.ofType<HandleChecker>().object,
        queue.object,
        () => deadLetter()
      )
      error = await bus.receive(new TestEvent()).catch((e: unknown) => e)
    })

    afterAll(async () => bus.dispose())

    it('should reject with the error of the transport, so the host retries the message', () => {
      expect(error).toBe(transportError)
    })

    it('should try once, and not return the message', () => {
      queue.verify(q => q.fail(It.isAny(), It.isAny()), Times.once())
      queue.verify(q => q.returnMessage(It.isAny(), It.isAny()), Times.never())
    })
  })
})
