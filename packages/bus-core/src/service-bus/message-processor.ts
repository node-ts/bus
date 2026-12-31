import { HandlerDispatcher } from '../handler/handler-dispatcher'
import { Logger } from '../logger'
import { MessageHandlingContext } from '../message-handling-context'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { AbandonedMessageGuard } from '../recoverability/abandoned-message-guard'
import { MessageLease } from '../recoverability/message-lease'
import { MessageSettler, Settlement } from '../recoverability/message-settler'
import { TransportMessage } from '../transport'
import { describeMessage } from '../transport/describe-message'
import { serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import { MessageOutcome } from '../wide-events'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { BusShuttingDown } from './error'

/**
 * Takes one received message, from the transport or a receiver, through its contexts, the incoming middleware and its
 * handlers to being settled
 */
export class MessageProcessor<TTransportMessage> {
  /**
   * @param leases the lease of each message the bus is handling right now, which a message's is in while it's processed
   * @param createLease begins the lease of a message that was just read
   * @param assertNotGivenUp throws if the bus has been disposed without waiting for the messages it was handling
   * @param hasReceiver whether messages come from a receiver, whose host is told which ones to retry
   */
  constructor(
    private readonly messageHandlingContext: Pick<
      MessageHandlingContext,
      'run'
    >,
    private readonly messageLifecycleContext: Pick<
      MessageLifecycleContext,
      'get' | 'run'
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
      'settleMessage' | 'setAside' | 'deadLetterAbandoned'
    >,
    private readonly abandonedMessageGuard: Pick<
      AbandonedMessageGuard,
      'admit' | 'release' | 'setAsideDelay' | 'limit'
    >,
    private readonly leases: Map<TransportMessage<unknown>, MessageLease>,
    private readonly createLease: (
      message: TransportMessage<TTransportMessage>
    ) => MessageLease,
    private readonly assertNotGivenUp: () => void,
    private readonly hasReceiver: boolean,
    private readonly settledMessages: Pick<
      SettledMessageReporter,
      'received' | 'failed' | 'settled'
    >,
    private readonly logger: Logger
  ) {}

  /**
   * Handles a message and settles it on the transport exactly once, after the incoming middleware and handlers
   * finish: deleted when handled, moved to the dead letter queue when failed with `failMessage()`, or retried or
   * dead-lettered as the recoverability policy decides when handling failed or `returnMessage()` was called. A message
   * whose earlier deliveries kept ending without it being settled can be set aside or dead-lettered instead of handled.
   * @returns how the message was settled, or `undefined` if settling it failed
   * @throws (with a Receiver) the handling error of a message that's being retried, so the host doesn't delete it,
   * or the transport's error if it couldn't be dead-lettered
   */
  async handleReceivedMessage(
    message: TransportMessage<TTransportMessage>
  ): Promise<Settlement | undefined> {
    this.settledMessages.received(message)
    let settlement: Settlement
    let lease: MessageLease | undefined
    try {
      if (message.readError) {
        this.settledMessages.failed(message, message.readError)
        throw message.readError
      }
      Object.freeze(message)
      // First, since its time is running
      const newLease = this.createLease(message)
      lease = newLease
      this.leases.set(message, newLease)

      this.logger.debug('Message read from transport', {
        ...describeMessage(message),
        failedAttempts: message.failedAttempts
      })

      settlement = await this.messageHandlingContext.run(
        message,
        async () =>
          this.messageLifecycleContext.run(
            { messageReturnedToQueue: false, messageFailed: false },
            async () => this.admitAndHandle(message, newLease)
          ),
        true,
        message
      )
    } catch (error) {
      this.logger.error(
        'Failed to handle and dispatch message from transport',
        { ...describeMessage(message), error: serializeError(error) }
      )
      this.settledMessages.settled(
        message,
        message.readError
          ? // The receiver's host delivers it again
            { outcome: MessageOutcome.Retried }
          : {
              outcome: MessageOutcome.SettlementFailed,
              settlementError: { error },
              abortReason: lease?.signal.reason
            }
      )
      // Receivers expect the host to return the message to the queue for retry
      if (this.hasReceiver) {
        throw error
      }
      return undefined
    } finally {
      lease?.stop()
      this.leases.delete(message)
      this.abandonedMessageGuard.release(message)
    }

    this.settledMessages.settled(message, {
      ...settlement,
      abortReason: lease.signal.reason
    })
    if ('error' in settlement && this.hasReceiver) {
      // The receiver host deletes messages that succeed, so a retried message must be reported as failed
      this.logger.debug(
        'Message is being retried and will be reported to the receiver host as failed',
        describeMessage(message)
      )
      throw settlement.error
    }
    return settlement
  }

  /**
   * Handles and settles a message, unless too many of its deliveries were abandoned. That's checked before the incoming
   * middleware, which could be what stops the process.
   */
  private async admitAndHandle(
    message: TransportMessage<TTransportMessage>,
    lease: MessageLease
  ): Promise<Settlement> {
    const admission = await this.abandonedMessageGuard.admit(message)
    if (admission === 'setAside') {
      lease.stop()
      return this.messageSettler.setAside(
        message,
        this.abandonedMessageGuard.setAsideDelay()
      )
    }
    // Not for one that's set aside, which comes back with the same count
    this.logAbandonedDeliveries(message)
    if (admission === 'deadLetter') {
      lease.stop()
      return this.messageSettler.deadLetterAbandoned(message)
    }

    let handlingFailure: { error: unknown } | undefined
    try {
      await this.middlewarePipeline.runIncoming(
        this.handlerDispatcher.createIncomingContext(message, lease.signal),
        async () =>
          this.handlerDispatcher.dispatchMessageToHandlers(
            message,
            lease.signal
          )
      )
    } catch (error) {
      handlingFailure = { error }
    }

    lease.stop()
    if (!this.messageLifecycleContext.get().hasFlushBegun) {
      try {
        this.assertNotGivenUp()
      } catch (error) {
        // Left as it is, so that it's delivered again
        return { outcome: MessageOutcome.Abandoned, error }
      }
    }
    // Settled outside the incoming middleware, so the message is still deleted when a middleware doesn't call next()
    return this.messageSettler.settleMessage(
      message,
      handlingFailure,
      isInstanceOf(lease.signal.reason, BusShuttingDown)
    )
  }

  private logAbandonedDeliveries(message: TransportMessage<unknown>): void {
    const { abandonedDeliveries } = message
    if (!abandonedDeliveries) {
      return
    }
    // One is normal when a service is deployed
    this.logger[abandonedDeliveries > 1 ? 'warn' : 'debug'](
      'Earlier deliveries of a message ended without it being settled. Its handler may stop the process, or outlast the time the transport gives it',
      {
        ...describeMessage(message),
        abandonedDeliveries,
        limit: this.abandonedMessageGuard.limit
      }
    )
  }
}
