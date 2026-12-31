import {
  FailMessageOutsideHandlingContext,
  ReturnMessageOutsideHandlingContext
} from '../error'
import { HandlerNotRegistered } from '../handler'
import { Logger } from '../logger'
import { MessageHandlingContext } from '../message-handling-context'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { RequestedSettlement } from '../middleware'
import { ReceivedMessageReturnedToQueue } from '../receiver'
import { MessageNotSendable, Transport, TransportMessage } from '../transport'
import { describeMessage } from '../transport/describe-message'
import { Milliseconds, serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import { MessageOutcome } from '../wide-events'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { WorkflowKeyHeld } from '../workflow/persistence/error'
import { causedBy } from './caused-by'
import { createMessageFailure } from './create-message-failure'
import {
  FailMessageRequested,
  MessageAbandoned,
  ReturnMessageRequested
} from './error'
import {
  deadLetter,
  isRecoverabilityAction,
  RecoverabilityAction,
  retry
} from './recoverability-action'
import { RecoverabilityPolicy } from './recoverability-policy'

/**
 * How a received message was settled on the transport once handling finished
 */
export type Settlement =
  | {
      outcome:
        | MessageOutcome.Handled
        | MessageOutcome.DeadLettered
        | MessageOutcome.SetAside
    }
  | {
      outcome: MessageOutcome.Retried | MessageOutcome.Abandoned
      /**
       * Reported to a receiver host, so it doesn't delete the message
       */
      error: unknown
      /**
       * How long until it's delivered again, if that's up to the bus
       */
      retryDelayMs?: Milliseconds
    }

/**
 * How many failed attempts at a message with no handler there are between warnings, so a policy that never
 * dead-letters it is noticed. The default policy stops well before the first.
 */
const UNHANDLED_WARNING_INTERVAL_ATTEMPTS = 100

/**
 * How long a message waits before it's handled again when the key of a workflow it starts is held by a transaction that
 * hasn't ended. It varies, so that messages for one key don't come back together, and is longer than a persistence waits
 * for the key, so that they leave most of the bus' workers and connections to other messages.
 */
const MIN_KEY_HELD_DELAY_MS: Milliseconds = 2_000
const MAX_KEY_HELD_DELAY_MS: Milliseconds = 5_000

const keyHeldDelay = (): Milliseconds =>
  Math.round(
    MIN_KEY_HELD_DELAY_MS +
      Math.random() * (MAX_KEY_HELD_DELAY_MS - MIN_KEY_HELD_DELAY_MS)
  )

/**
 * Whether handling a message failed because the key of a workflow it starts is held. An error that can't be read, such as a
 * revoked Proxy, isn't that, and mustn't stop the message from being settled.
 */
const isCausedByHeldKey = (error: unknown): boolean => {
  try {
    return causedBy(error, [WorkflowKeyHeld])
  } catch {
    return false
  }
}

/**
 * Creates `requestedSettlement()` for one message, reading its own lifecycle context however late it's called
 * @param readLifecycle reads the lifecycle context of that message
 */
const requestedSettlementOf =
  (
    readLifecycle: () =>
      { messageFailed: boolean; messageReturnedToQueue: boolean } | undefined
  ) =>
  (): RequestedSettlement | undefined => {
    const lifecycle = readLifecycle()
    if (lifecycle?.messageFailed) {
      return RequestedSettlement.Failed
    }
    return lifecycle?.messageReturnedToQueue
      ? RequestedSettlement.Returned
      : undefined
  }

/**
 * Decides what happens to a message once it's been handled, and does it: it's deleted, returned or dead-lettered, as
 * its handlers requested with `failMessage()` or `returnMessage()`, or as the recoverability policy decides
 */
export class MessageSettler<TTransportMessage> {
  /**
   * @param hasReceiver whether a receiver's host passes messages to the bus, and deletes those that are handled
   */
  constructor(
    private readonly transport: Pick<
      Transport<TTransportMessage>,
      'deleteMessage' | 'returnMessage' | 'setAside' | 'fail' | 'endpointName'
    >,
    private readonly recoverability: RecoverabilityPolicy,
    private readonly messageHandlingContext: Pick<
      MessageHandlingContext,
      'get'
    >,
    private readonly messageLifecycleContext: MessageLifecycleContext,
    private readonly hasReceiver: boolean,
    private readonly settledMessages: Pick<SettledMessageReporter, 'failed'>,
    private readonly logger: Logger
  ) {}

  /**
   * Has the message being handled moved to the dead letter queue once handling finishes
   * @throws FailMessageOutsideHandlingContext if called outside a message handling context of the bus
   */
  async failMessage(): Promise<void> {
    const context = this.messageLifecycleContext.get()
    const message = this.messageHandlingContext.get()
    if (!context || !message) {
      throw new FailMessageOutsideHandlingContext()
    }
    this.warnIfInboxRecordCommitted(
      'failMessage()',
      context.inboxRecordCommitted,
      message
    )
    this.messageLifecycleContext.set({ ...context, messageFailed: true })
    this.logger.debug(
      'Message will be moved to the dead letter queue once handled',
      describeMessage(message)
    )
  }

  /**
   * Has the message being handled returned to the queue for retry once handling finishes
   * @throws ReturnMessageOutsideHandlingContext if called outside a message handling context of the bus
   */
  async returnMessage(): Promise<void> {
    const context = this.messageLifecycleContext.get()
    const message = this.messageHandlingContext.get()
    if (!context || !message) {
      throw new ReturnMessageOutsideHandlingContext()
    }
    this.warnIfInboxRecordCommitted(
      'returnMessage()',
      context.inboxRecordCommitted,
      message
    )
    this.messageLifecycleContext.set({
      ...context,
      messageReturnedToQueue: true
    })
    this.logger.debug(
      'Message will be returned to the queue once handled',
      describeMessage(message)
    )
  }

  /**
   * Creates `requestedSettlement()` for the message being handled now, which can be called later from elsewhere
   */
  bindRequestedSettlement(): () => RequestedSettlement | undefined {
    return requestedSettlementOf(this.messageLifecycleContext.bindToCurrent())
  }

  /**
   * Notes that the message's transaction ended with its inbox record in it, so `failMessage()` and `returnMessage()`
   * warn from then on. The record was only committed if neither was called before.
   */
  noteInboxRecordCommitted(): void {
    if (this.messageLifecycleContext.isFailedOrReturned()) {
      return
    }
    this.messageLifecycleContext.set({
      ...this.messageLifecycleContext.get(),
      inboxRecordCommitted: true
    })
  }

  /**
   * Deletes, returns or dead-letters a message once its handling has finished. One that found the key of a workflow held by
   * a transaction that hasn't ended goes back without counting an attempt where the transport can do that, and is never
   * dead-lettered for it.
   * @param message the message that was handled
   * @param handlingFailure what the incoming middleware or handlers threw, if anything
   * @param isShuttingDown whether its handlers were told to stop because the bus is. If they fail then, the recoverability
   * policy isn't asked: the message goes back at once, without counting an attempt where the transport can do that.
   * @returns how the message was settled
   */
  async settleMessage(
    message: TransportMessage<TTransportMessage>,
    handlingFailure: { error: unknown } | undefined,
    isShuttingDown = false
  ): Promise<Settlement> {
    const { messageReturnedToQueue, messageFailed } =
      this.messageLifecycleContext.get()
    const description = describeMessage(message)
    const messageName = description.messageName!

    // The handler registry warns once about each unhandled message, as rolling deployments cause many of them
    const isUnhandled = isInstanceOf(
      handlingFailure?.error,
      HandlerNotRegistered
    )
    // Whatever else failed. In Postgres, its other handlers' statements fail with it, so there's no telling whether theirs
    // are failures of their own. One that is comes back once the key is free, and is settled then.
    const isKeyHeld = isCausedByHeldKey(handlingFailure?.error)
    if (handlingFailure && !isUnhandled) {
      this.logger[isShuttingDown || isKeyHeld ? 'warn' : 'error'](
        'Message was unsuccessfully handled',
        {
          ...description,
          failedAttempts: this.failedAttemptsOf(message),
          isShuttingDown,
          error: serializeError(handlingFailure.error)
        }
      )
    }

    if (messageFailed) {
      await this.deadLetterMessage(
        message,
        handlingFailure
          ? handlingFailure.error
          : new FailMessageRequested(messageName)
      )
      return { outcome: MessageOutcome.DeadLettered }
    }

    if (!handlingFailure && !messageReturnedToQueue) {
      if (!this.hasReceiver) {
        // Receivers assume that the host is responsible for deleting successful messages
        await this.transport.deleteMessage(message)
      }
      return { outcome: MessageOutcome.Handled }
    }

    const error = handlingFailure
      ? handlingFailure.error
      : new ReturnMessageRequested(messageName)
    this.settledMessages.failed(message, error)
    if (isShuttingDown && this.transport.setAside && !this.hasReceiver) {
      return this.setAside(message, 0)
    }
    if (isKeyHeld && this.transport.setAside && !this.hasReceiver) {
      return this.setAside(message, keyHeldDelay())
    }
    let action = isShuttingDown
      ? retry(0)
      : this.decideRecoverability(message, error)
    if (isKeyHeld && action.action === 'deadLetter') {
      // Nothing is wrong with the message, and the transaction that holds the key ends sooner or later
      action = retry(keyHeldDelay())
    }
    if (action.action === 'deadLetter') {
      await this.deadLetterMessage(message, error)
      return { outcome: MessageOutcome.DeadLettered }
    }

    const failedAttempts = this.failedAttemptsOf(message)
    if (
      isUnhandled &&
      failedAttempts % UNHANDLED_WARNING_INTERVAL_ATTEMPTS === 0
    ) {
      this.logger.warn('Message still has no handler and is being retried', {
        ...description,
        failedAttempts,
        help: "It's retried until the recoverability policy returns deadLetter(), so check that the policy stops at some point."
      })
    }

    this.logger.debug('Returning message to the queue for retry', {
      ...description,
      failedAttempts,
      delay: action.delay
    })
    let retryDelayMs: Milliseconds | undefined
    try {
      await this.transport.returnMessage(message, action.delay)
      retryDelayMs = action.delay
    } catch (returnError) {
      if (isInstanceOf(returnError, MessageNotSendable)) {
        // A retry would fail the same way each time, so it's dead-lettered with the error it was to be retried for
        this.logger.warn(
          "The broker would refuse the retry of a message however often it's tried, so the message will be moved to the dead letter queue",
          {
            ...description,
            failedAttempts,
            error: serializeError(returnError)
          }
        )
        await this.deadLetterMessage(message, error)
        return { outcome: MessageOutcome.DeadLettered }
      }
      if (!this.hasReceiver) {
        throw returnError
      }
      // The host still retries the message once it's reported as failed, just without the policy's delay
      this.logger.error('Failed to return received message to the queue', {
        ...description,
        error: serializeError(returnError)
      })
    }
    return {
      outcome: MessageOutcome.Retried,
      error: handlingFailure
        ? handlingFailure.error
        : new ReceivedMessageReturnedToQueue(message),
      ...(retryDelayMs === undefined ? {} : { retryDelayMs })
    }
  }

  /**
   * Puts a message back in the queue unhandled, without counting an attempt
   * @param delay how long until it can be read again
   */
  async setAside(
    message: TransportMessage<TTransportMessage>,
    delay: Milliseconds
  ): Promise<Settlement> {
    await this.transport.setAside!(message, delay)
    return { outcome: MessageOutcome.SetAside }
  }

  /**
   * Moves a message to the dead letter queue because too many deliveries in a row ended without it being settled. The
   * recoverability policy isn't asked, since a retry would start the count again.
   */
  async deadLetterAbandoned(
    message: TransportMessage<TTransportMessage>
  ): Promise<Settlement> {
    await this.deadLetterMessage(
      message,
      new MessageAbandoned(
        describeMessage(message).messageName!,
        message.abandonedDeliveries!
      ),
      message.failedAttempts ?? 0
    )
    return { outcome: MessageOutcome.DeadLettered }
  }

  /**
   * How many times handling a message has failed, counting the failure being settled
   */
  private failedAttemptsOf(message: TransportMessage<unknown>): number {
    // A transport or receiver written before failedAttempts existed may not set it
    return (message.failedAttempts ?? 0) + 1
  }

  /**
   * Asks the recoverability policy whether to retry or dead-letter a failed message. A policy that throws, or returns
   * anything but `deadLetter()` or `retry()` with a finite delay of 0 or more (such as `undefined` or a promise),
   * dead-letters it, so the message is kept but isn't retried in a tight loop.
   */
  private decideRecoverability(
    message: TransportMessage<TTransportMessage>,
    error: unknown
  ): RecoverabilityAction {
    try {
      const action: unknown = this.recoverability({
        error,
        message: message.domainMessage,
        attributes: message.attributes,
        failedAttempts: this.failedAttemptsOf(message)
      })
      if (isRecoverabilityAction(action)) {
        return action
      }
      if (action instanceof Promise) {
        // Policies are synchronous. Don't leave a rejection of the promise unhandled.
        action.catch(() => undefined)
      }
      this.logger.error(
        'Recoverability policy returned neither retry(delay) nor deadLetter(), so the message will be moved to the dead letter queue',
        {
          ...describeMessage(message),
          // Not the value, which could be anything the policy was given
          actionType: action instanceof Promise ? 'Promise' : typeof action
        }
      )
      return deadLetter()
    } catch (policyError) {
      this.logger.error(
        'Recoverability policy threw, so the message will be moved to the dead letter queue',
        {
          ...describeMessage(message),
          error: serializeError(policyError)
        }
      )
      return deadLetter()
    }
  }

  /**
   * Moves a message to the dead letter queue with its failure metadata
   * @param failedAttempts how many times handling it has failed
   */
  private async deadLetterMessage(
    message: TransportMessage<TTransportMessage>,
    error: unknown,
    failedAttempts = this.failedAttemptsOf(message)
  ): Promise<void> {
    this.settledMessages.failed(message, error)
    const failure = createMessageFailure(error, {
      failedAttempts,
      endpoint: this.transport.endpointName,
      messageId: message.attributes.messageId
    })
    this.logger.warn('Moving message to the dead letter queue', {
      ...describeMessage(message),
      failure
    })
    await this.transport.fail(message, failure)
  }

  /**
   * Warns when `failMessage()` or `returnMessage()` is called after the message's transaction was committed with its
   * inbox record, such as from incoming middleware after `next()`: its work is kept, and a retry, or a replay from the
   * dead letter queue, is skipped as already handled
   */
  private warnIfInboxRecordCommitted(
    requested: 'failMessage()' | 'returnMessage()',
    inboxRecordCommitted: boolean | undefined,
    message: TransportMessage<unknown>
  ): void {
    if (!inboxRecordCommitted) {
      return
    }
    this.logger.warn(
      `${requested} was called after the message's transaction was committed, such as from incoming middleware after next(). Its handlers' work and its inbox record are kept, so ${requested === 'failMessage()' ? 'replaying it from the dead letter queue' : 'its retry'} with the same messageId is skipped as already handled. Call ${requested} from a handler, handler middleware, or incoming middleware before next().`,
      describeMessage(message)
    )
  }
}
