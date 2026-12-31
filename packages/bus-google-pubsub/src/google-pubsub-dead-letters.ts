import {
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError,
  TransportDeadLetter,
  TransportDeadLetters,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { GooglePubSubDeadLetterQueueUnsafe } from './error'
import { GooglePubSubClients } from './google-pubsub-clients'
import {
  GooglePubSubMessage,
  toGooglePubSubMessage
} from './google-pubsub-message'
import { GooglePubSubPublisher } from './google-pubsub-publisher'
import { TRANSPORT_NAME } from './google-pubsub-topology'
import { withoutCopyAttributes } from './message-attributes'
import {
  explainIfDenied,
  hasCode,
  isNoLongerHeld,
  StatusCode
} from './pubsub-error'
import { ResourceNames } from './resource-names'

/**
 * How long a dead letter is held while it's looked at, and how often that's extended
 */
const HOLD_SECONDS = 60
const RENEW_EVERY_MS: Milliseconds = 20_000

/**
 * How long a poll waits for more dead letters
 */
const POLL_MS: Milliseconds = 3_000

/**
 * Pub/Sub never says that a queue is empty. This many polls in a row that find nothing from before the look began are taken
 * for the end.
 */
const EMPTY_POLLS = 2

const MESSAGES_PER_POLL = 100
/**
 * The most ack ids in a request, which can be 512 KB
 */
const ACK_IDS_PER_REQUEST = 1_000
const REQUEST_TIMEOUT_MS: Milliseconds = 30_000

/**
 * What Pub/Sub adds to a message that it dead-letters itself
 */
const SOURCE_SUBSCRIPTION = 'CloudPubSubDeadLetterSourceSubscription'
const SOURCE_PROJECT = 'CloudPubSubDeadLetterSourceSubscriptionProject'

interface HeldDeadLetter {
  message: GooglePubSubMessage
  /**
   * Forgets it once it's gone, so it isn't put back
   */
  letGo: () => void
}

/**
 * Reads, replays and removes dead letters. Pub/Sub can't show a message without holding it, so it holds them all, and lets
 * go of those it didn't change.
 *
 * The subscription has exactly-once delivery. Pub/Sub then says whether it still held a dead letter for this reader, so that two
 * readers don't both replay it.
 */
export class GooglePubSubDeadLetters implements TransportDeadLetters {
  /**
   * @param endpointName the service's queue, as it was configured
   */
  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly publisher: GooglePubSubPublisher,
    private readonly names: ResourceNames,
    private readonly endpointName: string,
    private readonly getLogger: () => Logger
  ) {}

  async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    await this.assertSafe()
    // Pub/Sub can keep a message back without saying so
    onIncomplete?.()
    const startedAt = Date.now()
    /**
     * The last ack id of each message, by its id
     */
    const held = new Map<string, string>()
    const seen = new Set<string>()
    const renewing = setInterval(() => {
      // One that fails is tried again, long before the others are delivered to someone else. It never rejects.
      void this.hold([...held.values()], HOLD_SECONDS)
    }, RENEW_EVERY_MS)
    try {
      let emptyPolls = 0
      while (emptyPolls < EMPTY_POLLS) {
        const messages = await this.poll()
        messages.forEach(({ id, ackId }) => held.set(id, ackId))
        await this.hold(
          messages.map(({ ackId }) => ackId),
          HOLD_SECONDS
        )
        const found = messages.filter(({ id }) => !seen.has(id))
        found.forEach(({ id }) => seen.add(id))
        // Others can keep arriving
        emptyPolls = found.some(
          ({ publishedAt }) => publishedAt.getTime() <= startedAt
        )
          ? 0
          : emptyPolls + 1
        for (const message of found) {
          yield this.toDeadLetter({
            message,
            letGo: () => held.delete(message.id)
          })
        }
      }
    } finally {
      clearInterval(renewing)
      await this.hold([...held.values()], 0)
    }
  }

  /**
   * Copies a dead letter to the service's queue, then acknowledges it
   */
  async replay({ raw }: TransportDeadLetter): Promise<boolean> {
    const { message, letGo } = raw as HeldDeadLetter
    await this.assertQueueExists()
    if (!(await this.renew(message))) {
      letGo()
      return false
    }
    try {
      await this.publisher.publish({
        topic: this.names.queueTopic,
        messageName: 'a dead letter',
        data: message.data,
        attributes: withoutCopyAttributes(message.attributes),
        timeoutMs: REQUEST_TIMEOUT_MS
      })
    } catch (error) {
      throw hasCode(error, StatusCode.NotFound)
        ? new EndpointNotFound(TRANSPORT_NAME, error)
        : hasCode(error, StatusCode.PermissionDenied)
          ? markUnchanged(error)
          : error
    }
    // From here on, any error leaves it in both queues, unless the queue went meanwhile and Pub/Sub dropped the copy
    if (!(await this.queueExists())) {
      throw new EndpointNotFound(TRANSPORT_NAME)
    }
    await this.acknowledge(message)
    letGo()
    return true
  }

  async remove({ raw }: TransportDeadLetter): Promise<boolean> {
    const { message, letGo } = raw as HeldDeadLetter
    try {
      await this.acknowledge(message)
    } catch (error) {
      if (!isNoLongerHeld(error)) {
        throw error
      }
      letGo()
      return false
    }
    letGo()
    return true
  }

  private async acknowledge({ ackId }: GooglePubSubMessage): Promise<void> {
    await this.clients.request(
      'remove a dead letter',
      REQUEST_TIMEOUT_MS,
      async options =>
        this.clients.subscriber.acknowledge(
          { subscription: this.names.deadLetterSubscription, ackIds: [ackId] },
          options
        )
    )
  }

  /**
   * Makes sure that nobody else has a dead letter, and gets it for long enough to change it
   * @returns `false` if someone else has it, or changed it
   */
  private async renew(message: GooglePubSubMessage): Promise<boolean> {
    try {
      await this.extend([message.ackId], HOLD_SECONDS)
      return true
    } catch (error) {
      if (isNoLongerHeld(error)) {
        return false
      }
      throw markUnchanged(error)
    }
  }

  private async extend(ackIds: string[], seconds: number): Promise<void> {
    await this.clients.request(
      'hold a dead letter',
      REQUEST_TIMEOUT_MS,
      async options =>
        this.clients.subscriber.modifyAckDeadline(
          {
            subscription: this.names.deadLetterSubscription,
            ackIds,
            ackDeadlineSeconds: seconds
          },
          options
        )
    )
  }

  /**
   * Holds dead letters for a time, or with 0 lets go of them. One that was changed or that ran out doesn't matter here, as it's
   * checked before it's changed.
   */
  private async hold(ackIds: string[], seconds: number): Promise<void> {
    for (let i = 0; i < ackIds.length; i += ACK_IDS_PER_REQUEST) {
      try {
        await this.extend(ackIds.slice(i, i + ACK_IDS_PER_REQUEST), seconds)
      } catch (error) {
        if (!isNoLongerHeld(error)) {
          this.getLogger().warn(
            seconds
              ? 'Could not hold the dead letters that are being looked at'
              : 'Could not put back the dead letters that were looked at. Pub/Sub does it within a minute.',
            { error: serializeError(error) }
          )
        }
      }
    }
  }

  private async poll(): Promise<GooglePubSubMessage[]> {
    const subscription = this.names.deadLetterSubscription
    try {
      const [{ receivedMessages }] = await this.clients.request(
        'answer a poll',
        POLL_MS + 1_000,
        async options =>
          this.clients.subscriber.pull(
            { subscription, maxMessages: MESSAGES_PER_POLL },
            { ...options, timeout: POLL_MS }
          ),
        { retries: false }
      )
      return (receivedMessages ?? []).map(message =>
        toGooglePubSubMessage(subscription, message)
      )
    } catch (error) {
      if (hasCode(error, StatusCode.DeadlineExceeded)) {
        return []
      }
      throw explainIfDenied(error, 'roles/pubsub.subscriber', subscription)
    }
  }

  /**
   * Checks that looking at a dead letter can't move it, and that Pub/Sub answers, since a poll without an answer looks empty
   */
  private async assertSafe(): Promise<void> {
    const name = this.names.deadLetterSubscription
    try {
      const [{ deadLetterPolicy }] = await this.getSubscription(name)
      if (deadLetterPolicy?.deadLetterTopic) {
        throw new GooglePubSubDeadLetterQueueUnsafe(name)
      }
    } catch (error) {
      throw hasCode(error, StatusCode.NotFound)
        ? new ResourcesNotProvisioned(TRANSPORT_NAME, [
            `Pub/Sub subscription ${name}`
          ])
        : explainIfDenied(error, 'roles/pubsub.viewer', name)
    }
  }

  /**
   * Checks that the service's queue keeps what's published to its topic, which drops it if it has no subscription
   */
  private async assertQueueExists(): Promise<void> {
    let exists: boolean
    try {
      exists = await this.queueExists()
    } catch (error) {
      throw markUnchanged(error)
    }
    if (!exists) {
      throw new EndpointNotFound(TRANSPORT_NAME)
    }
  }

  private async queueExists(): Promise<boolean> {
    const name = this.names.queueSubscription
    try {
      const [{ topic }] = await this.getSubscription(name)
      return topic === this.names.queueTopic
    } catch (error) {
      if (hasCode(error, StatusCode.NotFound)) {
        return false
      }
      throw explainIfDenied(error, 'roles/pubsub.viewer', name)
    }
  }

  private async getSubscription(subscription: string) {
    return this.clients.request(
      'look at a subscription',
      REQUEST_TIMEOUT_MS,
      async options =>
        this.clients.subscriber.getSubscription({ subscription }, options)
    )
  }

  private toDeadLetter(raw: HeldDeadLetter): TransportDeadLetter {
    const { id, attributes, data } = raw.message
    const failureHeader = attributes[FAILURE_HEADER]
    const movedFrom =
      failureHeader === undefined ? this.sourceOf(attributes) : undefined
    return {
      id,
      ...(movedFrom === undefined ? {} : { movedFrom }),
      failureHeader,
      messageId: attributes.messageId,
      body: data.toString('utf8'),
      raw
    }
  }

  /**
   * Names the service that Pub/Sub moved a message from, by the subscription it recorded. A message with a `bus-failure` was
   * moved by its service, which leaves that out.
   */
  private sourceOf(attributes: Record<string, string>): string | undefined {
    const subscription = attributes[SOURCE_SUBSCRIPTION]
    const queue =
      subscription === undefined
        ? undefined
        : ResourceNames.queueOf(subscription)
    if (queue === undefined) {
      return subscription
    }
    const project = attributes[SOURCE_PROJECT]
    if (project !== undefined && project !== this.clients.projectId) {
      return `projects/${project}/subscriptions/${subscription}`
    }
    return this.names.isOwnQueue(queue) ? this.endpointName : queue
  }
}

/**
 * Tells the bus that a dead letter is as it was
 */
const markUnchanged = (error: unknown): unknown =>
  error instanceof Error
    ? Object.assign(error, { isDeadLetterUnchanged: true })
    : error
