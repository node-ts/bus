import {
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  toFailureHeader
} from '@node-ts/bus-core'
import { MAX_ATTRIBUTES } from './assert-sendable'
import { GooglePubSubClients } from './google-pubsub-clients'
import { GooglePubSubMessage } from './google-pubsub-message'
import { GooglePubSubPublisher } from './google-pubsub-publisher'
import { limitFailure, MAX_FAILURE_PARTS } from './limit-failure'
import {
  ABANDONED_DELIVERIES_ATTRIBUTE,
  DUE_AT_ATTRIBUTE,
  FAILED_ATTEMPTS_ATTRIBUTE,
  splitAttributes,
  withoutCopyAttributes
} from './message-attributes'
import { isNoLongerHeld } from './pubsub-error'
import { ResourceNames } from './resource-names'

/**
 * How long acknowledging a message may take
 */
export const ACKNOWLEDGE_TIMEOUT_MS: Milliseconds = 10_000

/**
 * The least time a copy may take to publish, however short the lease of the original is
 */
const MIN_COPY_TIMEOUT_MS: Milliseconds = 5_000

/**
 * What a copy of a message says about its earlier deliveries
 */
export interface CopyState {
  failedAttempts: number
  abandonedDeliveries: number
  /**
   * When it may be handled, in milliseconds since the epoch, or `undefined` for at once
   */
  dueAt: number | undefined
}

/**
 * Ends the deliveries of messages. One that has to be delivered again is copied to the service's own queue, since Pub/Sub
 * can't keep one for a chosen time without counting it as another delivery.
 */
export class GooglePubSubSettler {
  /**
   * How long Pub/Sub holds a message for, once `initialize()` has read it from the subscriptions
   */
  leaseMs: Milliseconds

  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly publisher: GooglePubSubPublisher,
    private readonly names: ResourceNames,
    leaseMs: Milliseconds,
    private readonly logger: Logger
  ) {
    this.leaseMs = leaseMs
  }

  async acknowledge({
    subscription,
    ackId
  }: GooglePubSubMessage): Promise<void> {
    await this.clients.request(
      'acknowledge a message',
      ACKNOWLEDGE_TIMEOUT_MS,
      async options =>
        this.clients.subscriber.acknowledge(
          { subscription, ackIds: [ackId] },
          options
        )
    )
  }

  /**
   * Has Pub/Sub hold a message for some time from now, before it delivers it again
   * @returns `false` if another receiver certainly has it, which Pub/Sub only says with exactly-once delivery
   */
  async hold(
    { subscription, ackId }: GooglePubSubMessage,
    holdMs: Milliseconds
  ): Promise<boolean> {
    try {
      await this.clients.request(
        'hold a message',
        // Another try comes after a third of the lease
        Math.max(1_000, Math.min(this.leaseMs / 3, ACKNOWLEDGE_TIMEOUT_MS)),
        async options =>
          this.clients.subscriber.modifyAckDeadline(
            {
              subscription,
              ackIds: [ackId],
              ackDeadlineSeconds: Math.ceil(holdMs / 1_000)
            },
            options
          )
      )
      return true
    } catch (error) {
      if (isNoLongerHeld(error)) {
        return false
      }
      throw error
    }
  }

  /**
   * Puts a copy of a message in the service's queue, then acknowledges the message. If that fails, or the process stops, the
   * message is delivered again too, but it's never lost.
   * @throws MessageNotSendable if Pub/Sub would refuse the copy. The message is then still held.
   */
  async putBack(
    message: GooglePubSubMessage,
    messageName: string,
    { failedAttempts, abandonedDeliveries, dueAt }: CopyState
  ): Promise<void> {
    await this.publisher.publish(
      this.names.queueTopic,
      messageName,
      message.data,
      {
        ...withoutCopyAttributes(message.attributes),
        ...(failedAttempts
          ? { [FAILED_ATTEMPTS_ATTRIBUTE]: String(failedAttempts) }
          : {}),
        ...(abandonedDeliveries
          ? { [ABANDONED_DELIVERIES_ATTRIBUTE]: String(abandonedDeliveries) }
          : {}),
        ...(dueAt === undefined ? {} : { [DUE_AT_ATTRIBUTE]: String(dueAt) })
      },
      this.copyTimeoutMs
    )
    await this.acknowledge(message)
  }

  /**
   * Copies a message to the dead letter queue with its failure, then acknowledges it. The failure is shortened to what there's
   * room for, and logged if there's none.
   */
  async deadLetter(
    message: GooglePubSubMessage,
    messageName: string,
    failure: MessageFailure
  ): Promise<void> {
    const attributes = withoutCopyAttributes(message.attributes)
    const room =
      MAX_ATTRIBUTES - Object.keys(splitAttributes(attributes)).length
    const limited = limitFailure(failure, Math.min(room, MAX_FAILURE_PARTS))
    const publish = async (failureAttribute: Record<string, string>) =>
      this.publisher.publish(
        this.names.deadLetterTopic,
        messageName,
        message.data,
        { ...attributes, ...failureAttribute },
        this.copyTimeoutMs
      )
    let isWritten = false
    if (limited) {
      try {
        await publish({ [FAILURE_HEADER]: toFailureHeader(limited) })
        isWritten = true
      } catch (error) {
        if (!(error instanceof MessageNotSendable)) {
          throw error
        }
      }
    }
    if (!isWritten) {
      this.logger.warn(
        `Dead-lettering a message without its ${FAILURE_HEADER}, since it leaves no room for it`,
        { messageName, messageId: failure.messageId, failure }
      )
      await publish({})
    }
    await this.acknowledge(message)
  }

  /**
   * How long a copy may take. The bus renewed the lease within a third of it, and once it has ended the message is
   * delivered again, so that a copy would add to it.
   */
  private get copyTimeoutMs(): Milliseconds {
    return Math.max(MIN_COPY_TIMEOUT_MS, (this.leaseMs * 2) / 3)
  }
}
