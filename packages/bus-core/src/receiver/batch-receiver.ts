import throat from 'throat'
import { Logger } from '../logger'
import { MessageSerializer } from '../serialization'
import { MessageProcessor } from '../service-bus/message-processor'
import { Transport, TransportMessage } from '../transport'
import { serializeError } from '../util'
import { MessageOutcome } from '../wide-events'
import { ReceivedMessageFailure } from './received-message-failure'
import { Receiver } from './receiver'

/**
 * How many handled messages are deleted from the transport at once when a receiver asks for it
 */
const MAX_CONCURRENT_DELETES = 10

/**
 * Handles the batches of messages a receiver's host passes to `receive()`, and reports the results to the host
 */
export class BatchReceiver<TTransportMessage> {
  /**
   * @param concurrency how many messages of a batch are handled at once
   */
  constructor(
    private readonly receiver: Receiver,
    private readonly messageSerializer: MessageSerializer,
    private readonly transport: Pick<
      Transport<TTransportMessage>,
      'deleteMessage'
    >,
    private readonly messageProcessor: Pick<
      MessageProcessor<TTransportMessage>,
      'handleReceivedMessage'
    >,
    private readonly concurrency: number,
    private readonly logger: Logger
  ) {}

  /**
   * Handles a batch, as `BusInstance.receive()` describes
   */
  async receive<TReceiveResult>(message: unknown): Promise<TReceiveResult> {
    this.logger.info('Received messages to process')
    const messagesReceived = await this.receiver.receive(
      message,
      this.messageSerializer
    )
    const messagesToDispatch = (
      Array.isArray(messagesReceived) ? messagesReceived : [messagesReceived]
    ) as TransportMessage<TTransportMessage>[]

    this.logger.debug('Parsed messages from receiver', {
      numMessages: messagesToDispatch.length
    })

    // Throttle back to concurrency, since batch sizes can be far beyond this limit.
    const throttle = throat(this.concurrency)
    const handleMessage = (message: TransportMessage<TTransportMessage>) =>
      throttle(() => this.messageProcessor.handleReceivedMessage(message))

    if (!this.receiver.toReceiveResult) {
      await Promise.all(messagesToDispatch.map(handleMessage))
      this.logger.debug('All received messages dispatched to handlers')
      return undefined as TReceiveResult
    }

    const results = await Promise.allSettled(
      messagesToDispatch.map(handleMessage)
    )
    const failures: ReceivedMessageFailure[] = []
    const handled: TransportMessage<TTransportMessage>[] = []
    results.forEach((result, index) => {
      const message = messagesToDispatch[index]
      if (result.status === 'rejected') {
        failures.push({ message, error: result.reason as Error })
      } else if (result.value?.outcome === MessageOutcome.Handled) {
        handled.push(message)
      }
    })

    this.logger.debug('All received messages dispatched to handlers', {
      numFailed: failures.length
    })
    // A copy, since the receiver gets the list itself
    const deletable = new Set(handled)
    return (await this.receiver.toReceiveResult(failures, {
      handled,
      deleteMessages: async messages =>
        this.deleteHandledMessages(messages, deletable)
    })) as TReceiveResult
  }

  /**
   * Deletes messages that a receiver's host won't delete, because it's about to retry the batch they came in. One
   * that can't be deleted is only logged, so it doesn't hide why the batch failed. So is one that wasn't handled, which
   * is kept, since deleting a message that's waiting to be retried would lose it.
   * @param messages the messages the receiver asked to delete
   * @param handled the messages of the batch that were handled, which are the only ones deleted
   */
  private async deleteHandledMessages(
    messages: TransportMessage<unknown>[],
    handled: Set<TransportMessage<TTransportMessage>>
  ): Promise<void> {
    const toDelete: TransportMessage<TTransportMessage>[] = []
    messages.forEach(message => {
      const handledMessage = message as TransportMessage<TTransportMessage>
      if (handled.has(handledMessage)) {
        toDelete.push(handledMessage)
        return
      }
      this.logger.error(
        "Receiver asked to delete a message that wasn't handled, so it was kept. Only pass messages from batch.handled to deleteMessages().",
        { id: message.id, messageName: message.domainMessage.$name }
      )
    })

    const throttle = throat(MAX_CONCURRENT_DELETES)
    await Promise.all(
      toDelete.map(message =>
        throttle(async () => {
          try {
            await this.transport.deleteMessage(message)
          } catch (error) {
            this.logger.error(
              'Failed to delete handled message, so it may be handled again',
              {
                id: message.id,
                messageName: message.domainMessage.$name,
                error: serializeError(error)
              }
            )
          }
        })
      )
    )
  }
}
