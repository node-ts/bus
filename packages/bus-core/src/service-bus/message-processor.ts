import { HandlerDispatcher } from '../handler/handler-dispatcher'
import { Logger } from '../logger'
import { MessageHandlingContext } from '../message-handling-context'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { MessageSettler, Settlement } from '../recoverability/message-settler'
import { TransportMessage } from '../transport'
import { serializeError } from '../util'
import { RunningUserCode } from './running-user-code'

/**
 * Takes one received message, from the transport or a receiver, through its contexts, the incoming middleware and its
 * handlers to being settled
 */
export class MessageProcessor<TTransportMessage> {
  /**
   * @param messagesBeingHandled the messages the bus is handling right now, which a message is in while it's processed
   * @param hasReceiver whether messages come from a receiver, whose host is told which ones to retry
   */
  constructor(
    private readonly messageHandlingContext: Pick<
      MessageHandlingContext,
      'run'
    >,
    private readonly messageLifecycleContext: Pick<
      MessageLifecycleContext,
      'run'
    >,
    private readonly middlewarePipeline: Pick<
      MiddlewarePipeline,
      'runIncoming'
    >,
    private readonly handlerDispatcher: Pick<
      HandlerDispatcher,
      'createIncomingContext' | 'dispatchMessageToHandlers'
    >,
    private readonly messageSettler: Pick<
      MessageSettler<TTransportMessage>,
      'settleMessage'
    >,
    private readonly messagesBeingHandled: Set<TransportMessage<unknown>>,
    private readonly runningUserCode: RunningUserCode,
    private readonly hasReceiver: boolean,
    private readonly logger: Logger
  ) {}

  /**
   * Handles a message and settles it on the transport exactly once, after the incoming middleware and handlers
   * finish: deleted when handled, moved to the dead letter queue when failed with `failMessage()`, or retried or
   * dead-lettered as the recoverability policy decides when handling failed or `returnMessage()` was called.
   * @returns how the message was settled, or `undefined` if settling it failed
   * @throws (with a Receiver) the handling error of a message that's being retried, so the host doesn't delete it,
   * or the transport's error if it couldn't be dead-lettered
   */
  async handleReceivedMessage(
    message: TransportMessage<TTransportMessage>
  ): Promise<Settlement | undefined> {
    let settlement: Settlement
    try {
      if (message.readError) {
        throw message.readError
      }
      Object.freeze(message)

      this.logger.debug('Message read from transport', { message })

      this.messagesBeingHandled.add(message)
      settlement = await this.messageHandlingContext.run(
        message,
        async () =>
          this.messageLifecycleContext.run(
            { messageReturnedToQueue: false, messageFailed: false },
            async () => {
              let handlingFailure: { error: unknown } | undefined
              try {
                await this.runningUserCode.run(async () =>
                  this.middlewarePipeline.runIncoming(
                    this.handlerDispatcher.createIncomingContext(message),
                    async () =>
                      this.runningUserCode.leaveOut(async () =>
                        this.handlerDispatcher.dispatchMessageToHandlers(
                          message
                        )
                      )
                  )
                )
              } catch (error) {
                handlingFailure = { error }
              }

              // Settled outside the incoming middleware, so the message is still deleted when a middleware
              // doesn't call next()
              return this.messageSettler.settleMessage(message, handlingFailure)
            }
          ),
        true,
        message
      )
    } catch (error) {
      this.logger.error(
        'Failed to handle and dispatch message from transport',
        { error: serializeError(error) }
      )
      // Receivers expect the host to return the message to the queue for retry
      if (this.hasReceiver) {
        throw error
      }
      return undefined
    } finally {
      this.messagesBeingHandled.delete(message)
    }

    if (settlement.outcome === 'retried' && this.hasReceiver) {
      // The receiver host deletes messages that succeed, so a retried message must be reported as failed
      this.logger.debug(
        'Message is being retried and will be reported to the receiver host as failed',
        { message }
      )
      throw settlement.error
    }
    return settlement
  }
}
