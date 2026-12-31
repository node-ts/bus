import {
  ConnectionHealth,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  toFailureHeader
} from '@node-ts/bus-core'
import { MAX_ATTRIBUTES } from './assert-sendable'
import { BackgroundWork } from './background-work'
import { CopyDestination } from './copy-destination'
import { GooglePubSubLeaseEnded } from './error'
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
import { MessageLeases } from './message-leases'
import { hasCode, isNoLongerHeld, StatusCode } from './pubsub-error'
import { RequestBatcher } from './request-batcher'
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
 * How long it goes on looking whether a copy was kept, while it holds the original
 */
const CONFIRM_FOR_MS: Milliseconds = 60_000

/**
 * How many acknowledgements can wait for Pub/Sub to confirm them before the workers do too. If the process is killed, that many
 * messages that were handled are handled again, and one more for each worker. With 25, a backlog of quick messages was handled a
 * third slower on Google.
 */
const MAX_UNCONFIRMED = 50

/**
 * The same for retries and dead letters. They have a limit of their own, since each waits for a look at its queue, which takes
 * up to half a second, so a few failures would otherwise hold up the workers.
 */
const MAX_UNCONFIRMED_COPIES = 200

/**
 * How long it's careful for after a message arrived that was abandoned before
 */
const CAREFUL_MS: Milliseconds = 10_000

/**
 * What a request about several messages can have. Pub/Sub allows 512 KB of ack ids.
 */
const SHARED_REQUEST = { items: 1_000, bytes: 400_000, requests: 4 }

/**
 * A message to hold for a time, or to acknowledge
 */
interface Settling {
  message: GooglePubSubMessage
  seconds: number
}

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

export interface PutBackOptions {
  /**
   * Whether to wait until the message is gone, rather than only until the copy is published
   */
  isLast?: boolean
  /**
   * Whether no worker had the message, so that it's put back along with others
   */
  isUnread?: boolean
}

/**
 * Ends the deliveries of messages. One that has to be delivered again is copied to the service's own queue, since Pub/Sub
 * can't keep one for a chosen time without counting it as another delivery.
 *
 * While the transport receives, workers don't wait until Pub/Sub has confirmed that a message is gone, which would take longer
 * than most handlers. A message whose confirmation fails is delivered again.
 */
export class GooglePubSubSettler {
  private readonly acknowledgements = new RequestBatcher<GooglePubSubMessage>(
    async messages => this.requestAcknowledge(messages),
    SHARED_REQUEST,
    ({ ackId }) => ackId.length
  )
  private readonly holds = new RequestBatcher<Settling>(
    async settling => this.requestHold(settling),
    SHARED_REQUEST,
    ({ message }) => message.ackId.length
  )
  private readonly queue: CopyDestination
  private readonly deadLetterQueue: CopyDestination
  private isReceiving = false
  private carefulUntil = -Infinity
  private readonly acknowledging = new BackgroundWork(MAX_UNCONFIRMED)
  private readonly copying = new BackgroundWork(MAX_UNCONFIRMED_COPIES)

  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly publisher: GooglePubSubPublisher,
    private readonly names: ResourceNames,
    readonly leases: MessageLeases,
    private readonly logger: Logger
  ) {
    // The bus gives the others a second to be set aside before it hands out one that may stop the process
    const isUrgent = () => !this.isReceiving || this.isCareful
    this.queue = new CopyDestination(
      clients,
      () => ({
        topic: names.queueTopic,
        subscription: names.queueSubscription
      }),
      "The subscription of the service's queue is missing, so messages can't be retried",
      isUrgent
    )
    this.deadLetterQueue = new CopyDestination(
      clients,
      () => ({
        topic: names.deadLetterTopic,
        subscription: names.deadLetterSubscription
      }),
      "The subscription of the dead letter queue is missing, so messages can't be dead-lettered",
      isUrgent
    )
  }

  /**
   * What copies can't be made for, if anything
   */
  get health(): ConnectionHealth | undefined {
    return this.queue.health ?? this.deadLetterQueue.health
  }

  /**
   * Whether a message may stop the process soon, since one arrived that was abandoned before. Everything that was read and isn't
   * settled by then is abandoned with it, and would be taken for its cause in the end. So nothing is read ahead meanwhile, and
   * a worker only goes on once its message is gone.
   */
  get isCareful(): boolean {
    return performance.now() < this.carefulUntil
  }

  /**
   * Notes that a message arrived that was abandoned before
   */
  beCareful(): void {
    this.carefulUntil = performance.now() + CAREFUL_MS
  }

  /**
   * Notes that the transport receives
   */
  start(): void {
    this.isReceiving = true
    this.queue.start()
    this.deadLetterQueue.start()
  }

  /**
   * Has whatever is settled from now on wait for Pub/Sub's answer
   */
  stop(): void {
    this.isReceiving = false
    this.queue.stop()
    this.deadLetterQueue.stop()
  }

  /**
   * Waits until Pub/Sub has answered about every message that was settled
   */
  async flush(): Promise<void> {
    await Promise.all([this.acknowledging.flush(), this.copying.flush()])
  }

  /**
   * Removes a message that was handled
   */
  async delete(message: GooglePubSubMessage): Promise<void> {
    await this.confirm(
      message,
      async () =>
        this.acknowledge(message).finally(() => this.leases.end(message)),
      this.acknowledging
    )
  }

  /**
   * Has Pub/Sub hold a message that's handled for another lease
   * @returns `false` if it's certain that it was delivered again
   */
  async renew(message: GooglePubSubMessage): Promise<boolean> {
    if (this.leases.isDeliveredAgain(message)) {
      return false
    }
    const askedAt = performance.now()
    const { leaseMs } = this.leases
    try {
      await this.requestToHold(message, leaseMs)
    } catch (error) {
      if (isNoLongerHeld(error)) {
        return false
      }
      throw error
    }
    this.leases.extend(message, askedAt, leaseMs)
    return true
  }

  /**
   * Has Pub/Sub hold a message until it's due, and deliver it again then
   */
  async hide(
    message: GooglePubSubMessage,
    holdMs: Milliseconds
  ): Promise<void> {
    this.leases.end(message)
    await this.requestToHold(message, holdMs)
  }

  /**
   * Puts a copy of a message in the service's queue, then acknowledges the message once the copy was certainly kept. If that
   * fails, or the process stops, the message is delivered again too, but it's never lost.
   * @throws MessageNotSendable if Pub/Sub would refuse the copy. The message is then still held.
   * @throws GooglePubSubLeaseEnded if the message may have been delivered again, so that a copy would add to it
   * @throws ResourcesNotProvisioned if the queue has no subscription, so that Pub/Sub would drop the copy
   */
  async putBack(
    message: GooglePubSubMessage,
    messageName: string,
    { failedAttempts, abandonedDeliveries, dueAt }: CopyState,
    { isLast = false, isUnread = false }: PutBackOptions = {}
  ): Promise<void> {
    await this.replaceByCopy(
      message,
      messageName,
      this.queue,
      async () => {
        const copy = {
          topic: this.names.queueTopic,
          messageName,
          data: message.data,
          attributes: {
            ...withoutCopyAttributes(message.attributes),
            ...(failedAttempts
              ? { [FAILED_ATTEMPTS_ATTRIBUTE]: String(failedAttempts) }
              : {}),
            ...(abandonedDeliveries
              ? {
                  [ABANDONED_DELIVERIES_ATTRIBUTE]: String(abandonedDeliveries)
                }
              : {}),
            ...(dueAt === undefined
              ? {}
              : { [DUE_AT_ATTRIBUTE]: String(dueAt) })
          },
          timeoutMs: this.copyTimeoutMs
        }
        await (isUnread
          ? this.publisher.publishWithOthers(copy)
          : this.publisher.publish(copy))
      },
      isLast
    )
  }

  /**
   * Copies a message to the dead letter queue with its failure, then acknowledges it once the copy was certainly kept. The
   * failure is shortened to what there's room for, and logged if there's none.
   * @throws GooglePubSubLeaseEnded, ResourcesNotProvisioned as `putBack()` does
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
      this.publisher.publish({
        topic: this.names.deadLetterTopic,
        messageName,
        data: message.data,
        attributes: { ...attributes, ...failureAttribute },
        timeoutMs: this.copyTimeoutMs
      })
    await this.replaceByCopy(
      message,
      messageName,
      this.deadLetterQueue,
      async () => {
        if (limited) {
          try {
            await publish({ [FAILURE_HEADER]: toFailureHeader(limited) })
            return
          } catch (error) {
            if (!(error instanceof MessageNotSendable)) {
              throw error
            }
          }
        }
        this.logger.warn(
          `Dead-lettering a message without its ${FAILURE_HEADER}, since it leaves no room for it`,
          { messageName, messageId: failure.messageId, failure }
        )
        await publish({})
      },
      false
    )
  }

  /**
   * Publishes a copy of a message while the message is held, then acknowledges it. The message has to be held all the while:
   * Pub/Sub would deliver it again otherwise, and there would be two.
   */
  private async replaceByCopy(
    message: GooglePubSubMessage,
    messageName: string,
    destination: CopyDestination,
    publish: () => Promise<void>,
    isLast: boolean
  ): Promise<void> {
    const stopRenewing = await this.keepHolding(message, messageName)
    const letGo = () => {
      stopRenewing()
      this.leases.end(message)
    }
    try {
      await destination.assertKeeps()
      await publish()
    } catch (error) {
      letGo()
      throw error
    }
    const finish = async () => {
      try {
        await this.assertKept(message, destination)
        await this.acknowledge(message)
      } finally {
        letGo()
      }
    }
    await (isLast ? finish() : this.confirm(message, finish, this.copying))
  }

  /**
   * Renews a message until the function it returns is called. If it rejects, the message is left for Pub/Sub to deliver again.
   * @throws GooglePubSubLeaseEnded if it isn't certain that it's still held
   */
  private async keepHolding(
    message: GooglePubSubMessage,
    messageName: string
  ): Promise<() => void> {
    const { leaseMs } = this.leases
    const assertHeld = () => {
      if (!this.leases.remainingMs(message)) {
        throw new GooglePubSubLeaseEnded(
          messageName,
          message.attributes.messageId,
          leaseMs
        )
      }
    }
    try {
      assertHeld()
      if (this.leases.remainingMs(message) < leaseMs / 2) {
        await this.renew(message)
        assertHeld()
      }
    } catch (error) {
      this.leases.end(message)
      throw error
    }
    const renewing = setInterval(() => {
      // Tried again after another third of the lease
      this.renew(message).catch(() => undefined)
    }, leaseMs / 3)
    return () => clearInterval(renewing)
  }

  /**
   * Makes sure that a copy that was published has been kept. If that can't be told at the moment, it's tried again for as long as
   * the message is held, since giving up would leave both.
   */
  private async assertKept(
    message: GooglePubSubMessage,
    destination: CopyDestination
  ): Promise<void> {
    const startedAt = performance.now()
    while (true) {
      try {
        await destination.look()
        return
      } catch (error) {
        if (
          error instanceof ResourcesNotProvisioned ||
          hasCode(error, StatusCode.PermissionDenied) ||
          this.clients.isClosed ||
          !this.leases.remainingMs(message) ||
          performance.now() - startedAt > CONFIRM_FOR_MS
        ) {
          throw error
        }
      }
    }
  }

  /**
   * Finishes settling a message. While the transport receives, that isn't waited for, unless many others aren't finished
   * either or a message may stop the process.
   * @param others what isn't finished yet
   */
  private async confirm(
    message: GooglePubSubMessage,
    finish: () => Promise<void>,
    others: BackgroundWork
  ): Promise<void> {
    const finished = finish()
    if (!this.isReceiving || this.isCareful) {
      await finished
      return
    }
    await others.add(
      finished.catch((error: unknown) => {
        this.logger.error(
          'Could not make sure that a message was settled, so Pub/Sub delivers it again',
          {
            messageId: message.attributes.messageId,
            error: serializeError(error)
          }
        )
      })
    )
  }

  private async acknowledge(message: GooglePubSubMessage): Promise<void> {
    await this.acknowledgements.add(message.subscription, message)
  }

  private async requestToHold(
    message: GooglePubSubMessage,
    holdMs: Milliseconds
  ): Promise<void> {
    const seconds = Math.ceil(holdMs / 1_000)
    await this.holds.add(`${seconds} ${message.subscription}`, {
      message,
      seconds
    })
  }

  private async requestAcknowledge(
    messages: GooglePubSubMessage[]
  ): Promise<void> {
    const [{ subscription }] = messages
    const ackIds = messages.map(({ ackId }) => ackId)
    await this.clients.request(
      'acknowledge messages',
      ACKNOWLEDGE_TIMEOUT_MS,
      async options =>
        this.clients.subscriber.acknowledge({ subscription, ackIds }, options)
    )
  }

  private async requestHold(settling: Settling[]): Promise<void> {
    const [
      {
        message: { subscription },
        seconds
      }
    ] = settling
    const ackIds = settling.map(({ message }) => message.ackId)
    await this.clients.request(
      'hold messages',
      // Another try comes after a third of the lease
      Math.max(
        1_000,
        Math.min(this.leases.leaseMs / 3, ACKNOWLEDGE_TIMEOUT_MS)
      ),
      async options =>
        this.clients.subscriber.modifyAckDeadline(
          { subscription, ackIds, ackDeadlineSeconds: seconds },
          options
        )
    )
  }

  /**
   * How long a copy may take to publish
   */
  private get copyTimeoutMs(): Milliseconds {
    return Math.max(MIN_COPY_TIMEOUT_MS, (this.leases.leaseMs * 2) / 3)
  }
}
