import {
  FAILURE_HEADER,
  fromFailureHeader,
  InMemoryMessage,
  MessageFailure,
  MessageNotSendable,
  TransportInitializationOptions,
  TransportMessage,
  TransportOutgoingMessage
} from '@node-ts/bus-core'
import { Event, Message } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import { TestSystemMessage } from '../helpers/test-system-message'
import { TestUnhandledMessage } from '../helpers/test-unhandled-message'
import { DeadLetteredMessage } from '../transport-tests'
import { SerializingInMemoryQueue } from './serializing-in-memory-queue'

/**
 * A serializing in-memory queue with the callbacks `transportTests` needs. It also queues
 * `TestSystemMessage`, which only has a custom handler, like a broker delivering a message from a topic the bus
 * subscribes to, and `TestUnhandledMessage`, which has no handler, like a broker delivering a message sent straight to
 * the queue. `InMemoryQueue` discards any other message without a registered handler. It can't send a sticky attribute
 * with a space in its name, like SNS.
 */
export class TransportTestInMemoryQueue extends SerializingInMemoryQueue {
  private readonly deadLetterEvents = new EventEmitter()
  private deadLettersRead = 0

  async initialize(options?: TransportInitializationOptions): Promise<void> {
    const handlerRegistry = options!.handlerRegistry
    await super.initialize({
      ...options!,
      handlerRegistry: Object.create(handlerRegistry, {
        getMessageNames: {
          value: () => [
            ...handlerRegistry.getMessageNames(),
            TestSystemMessage.NAME,
            TestUnhandledMessage.NAME
          ]
        }
      }) as typeof handlerRegistry
    })
  }

  assertSendable(outgoing: TransportOutgoingMessage): void {
    super.assertSendable(outgoing)
    const refused = Object.keys(outgoing.attributes.stickyAttributes).find(
      name => name.includes(' ')
    )
    if (refused) {
      throw new MessageNotSendable(
        outgoing.message.$name,
        'TransportTestInMemoryQueue',
        `the name of its sticky attribute ${JSON.stringify(refused)} has a space`
      )
    }
  }

  async fail(
    transportMessage: TransportMessage<InMemoryMessage>,
    failure: MessageFailure
  ): Promise<void> {
    await super.fail(transportMessage, failure)
    this.deadLetterEvents.emit('changed')
  }

  /**
   * Publishes a `TestSystemMessage` straight to the queue, without the bus, so it has no `messageId` or `sentAt`
   * @param systemMessage the value of the message's `systemMessage` attribute
   */
  publishSystemMessage = async (systemMessage: string): Promise<void> =>
    this.publish(new TestSystemMessage() as unknown as Event, {
      attributes: { systemMessage },
      stickyAttributes: {}
    })

  /**
   * Waits for a message to be dead-lettered, then returns every message dead-lettered since the last call
   */
  readAllFromDeadLetterQueue = async (): Promise<DeadLetteredMessage[]> => {
    while (this.deadLetterQueueDepth <= this.deadLettersRead) {
      await once(this.deadLetterEvents, 'changed')
    }
    const deadLetters = this.deadLetterQueue.slice(this.deadLettersRead)
    this.deadLettersRead = this.deadLetterQueueDepth
    return deadLetters.map(deadLetter => ({
      message: deadLetter.domainMessage as Message,
      attributes: deadLetter.attributes,
      failure: fromFailureHeader(deadLetter.raw.headers[FAILURE_HEADER])
    }))
  }
}
