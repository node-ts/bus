import {
  ConnectionHealth,
  Logger,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { Delivery, readDelivery, WAIT_LOCALLY_MS } from './delivery'
import { GooglePubSubClients } from './google-pubsub-clients'
import {
  GooglePubSubMessage,
  toGooglePubSubMessage
} from './google-pubsub-message'
import { GooglePubSubSettler } from './google-pubsub-settler'
import { PollHealth } from './poll-health'
import {
  explainIfDenied,
  hasCode,
  isConnectionProblem,
  StatusCode
} from './pubsub-error'
import {
  ADMINISTRATION_CONCURRENCY,
  settleWithConcurrency
} from './with-concurrency'

/**
 * How long a poll waits for a message. That of the queue is shorter, since a quick one follows it, which shows that Pub/Sub
 * still answers.
 */
const POLL_MS: Milliseconds = 90_000
const QUEUE_POLL_MS: Milliseconds = 25_000

/**
 * How long a poll that doesn't wait for a message may take. Google takes 2 to 4 seconds to say that there's none.
 */
const QUICK_POLL_MS: Milliseconds = 15_000

/**
 * The most messages Pub/Sub returns to one poll
 */
const MAX_MESSAGES_PER_POLL = 1_000

/**
 * How long to wait after a poll failed, which doubles each time
 */
const MIN_RETRY_MS: Milliseconds = 250
const MAX_RETRY_MS: Milliseconds = 5_000

/**
 * The longest Pub/Sub can be told to hold a message for
 */
export const MAX_HOLD_MS: Milliseconds = 600_000

/**
 * A message that was read, and what's known of its earlier deliveries
 */
export interface ReceivedMessage {
  message: GooglePubSubMessage
  delivery: Delivery
}

/**
 * A message that waits here for a worker
 */
interface BufferedMessage extends ReceivedMessage {
  /**
   * When a worker could first have had it, on the clock of `performance.now()`
   */
  readySince: number
  timer: NodeJS.Timeout | undefined
}

/**
 * A subscription that's polled
 */
interface PolledSubscription {
  readonly name: string
  readonly index: number
  readonly isQueue: boolean
  /**
   * What ends the poll that's waiting, if there's one
   */
  poll: AbortController | undefined
  /**
   * Whether the last poll returned as many messages as it asked for, so there may be more
   */
  isFull: boolean
  /**
   * Whether the next poll shouldn't wait for a message
   */
  isQuickNext: boolean
  /**
   * How many polls in a row have failed
   */
  failures: number
  /**
   * What was logged about them
   */
  logged: 'unanswered' | 'refused' | undefined
  retryTimer: NodeJS.Timeout | undefined
  /**
   * The messages that a worker can have
   */
  readonly ready: BufferedMessage[]
  /**
   * Those that are due within a moment
   */
  readonly waiting: Set<BufferedMessage>
}

/**
 * Receives the service's messages, by polling each of its subscriptions while a worker waits for one.
 *
 * Google recommends a stream for each subscription instead. That limits how many messages are held at a time, and counts
 * those that are held until a retry is due, so a few of these would stop the others.
 */
export class GooglePubSubReceiver {
  private isStarted = false
  private subscriptions: PolledSubscription[] = []
  /**
   * The subscription that a message was last taken from, so that a busy one doesn't keep the others waiting
   */
  private lastServed = 0
  private readonly readers: ((message: ReceivedMessage | undefined) => void)[] =
    []
  /**
   * What `stop()` waits for: polls, and putting back what can't be handled yet
   */
  private readonly work = new Set<Promise<void>>()
  private readonly pollHealth: PollHealth
  private hasLoggedMissingCount = false

  /**
   * @param maxHoldMs the longest a message is held for until it's due, after which it's copied again
   */
  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly settler: GooglePubSubSettler,
    private readonly logger: Logger,
    private readonly maxHoldMs: Milliseconds
  ) {
    this.pollHealth = new PollHealth(() => clients.answeredAt)
  }

  /**
   * What the polls say of the connection
   */
  get health(): ConnectionHealth {
    return this.isStarted ? this.pollHealth.report() : { status: 'unknown' }
  }

  /**
   * Begins to receive
   * @param subscriptions the paths of the subscriptions, with that of the queue first
   */
  async start(subscriptions: string[]): Promise<void> {
    await this.clients.openPollers(subscriptions.length)
    this.pollHealth.start()
    this.subscriptions = subscriptions.map((name, index) => ({
      name,
      index,
      isQueue: index === 0,
      poll: undefined,
      isFull: false,
      // Shows at once whether it can be received from
      isQuickNext: index === 0,
      failures: 0,
      logged: undefined,
      retryTimer: undefined,
      ready: [],
      waiting: new Set()
    }))
    this.lastServed = 0
    this.isStarted = true
  }

  /**
   * Waits for a message
   * @returns the message, or `undefined` once it's stopped
   */
  async next(): Promise<ReceivedMessage | undefined> {
    if (!this.isStarted) {
      return undefined
    }
    return new Promise(resolve => {
      this.readers.push(resolve)
      this.pump()
    })
  }

  /**
   * Ends the polls and the reads that are waiting, and puts back the messages that weren't read
   */
  async stop(): Promise<void> {
    await settleWithConcurrency(
      this.halt(),
      ADMINISTRATION_CONCURRENCY,
      async message => this.putBack(message)
    )
    while (this.work.size) {
      await Promise.all(this.work)
    }
  }

  /**
   * Ends the polls and the reads that are waiting, and leaves what wasn't read for Pub/Sub to deliver again
   * @returns the messages that weren't read
   */
  halt(): ReceivedMessage[] {
    if (!this.isStarted) {
      return []
    }
    this.isStarted = false
    this.readers.splice(0).forEach(resolve => resolve(undefined))
    return this.subscriptions.flatMap(subscription => {
      clearTimeout(subscription.retryTimer)
      subscription.poll?.abort()
      const messages = [...subscription.ready, ...subscription.waiting]
      messages.forEach(({ timer }) => clearTimeout(timer))
      return messages
    })
  }

  /**
   * Gives messages to the readers that wait, and polls for those that still do
   */
  private pump(): void {
    if (!this.isStarted) {
      return
    }
    while (this.readers.length) {
      const message = this.takeNext()
      if (!message) {
        break
      }
      clearTimeout(message.timer)
      this.readers.shift()!(message)
    }
    if (!this.readers.length) {
      return
    }
    const fullCount = this.subscriptions.filter(({ isFull }) => isFull).length
    const share = Math.floor(this.readers.length / Math.max(1, fullCount))
    for (const subscription of this.subscriptions) {
      if (!subscription.poll && !subscription.retryTimer) {
        this.track(
          this.poll(
            subscription,
            subscription.isFull
              ? Math.min(Math.max(1, share), MAX_MESSAGES_PER_POLL)
              : 1
          )
        )
      }
    }
  }

  private takeNext(): BufferedMessage | undefined {
    const { length } = this.subscriptions
    for (let offset = 1; offset <= length; offset++) {
      const index = (this.lastServed + offset) % length
      const message = this.subscriptions[index].ready.shift()
      if (message) {
        this.lastServed = index
        return message
      }
    }
    return undefined
  }

  private async poll(
    subscription: PolledSubscription,
    maxMessages: number
  ): Promise<void> {
    const { name, index, isQueue, isQuickNext: isQuick } = subscription
    const controller = new AbortController()
    subscription.poll = controller
    const startedAt = new Date()
    try {
      const [{ receivedMessages }] = await this.clients.request(
        'answer a poll',
        // Only so that a poll which is refused no answer ends too. The deadline comes first.
        (isQuick ? QUICK_POLL_MS : isQueue ? QUEUE_POLL_MS : POLL_MS) + 1_000,
        async options =>
          this.clients.pollerFor(index).pull(
            {
              subscription: name,
              maxMessages,
              ...(isQuick ? { returnImmediately: true } : {})
            },
            { ...options, timeout: options.timeout - 1_000 }
          ),
        { retries: false, controller }
      )
      const messages = receivedMessages ?? []
      subscription.isFull = messages.length >= maxMessages
      subscription.isQuickNext = false
      this.noteAnswer(subscription)
      messages.forEach(message =>
        this.receive(subscription, toGooglePubSubMessage(name, message))
      )
    } catch (error) {
      if (!this.isStarted || controller.signal.aborted) {
        return
      }
      subscription.isFull = false
      if (!isQuick && hasCode(error, StatusCode.DeadlineExceeded)) {
        // There was no message, or no answer
        subscription.isQuickNext = isQueue
      } else {
        this.noteFailure(subscription, error, isQuick ? startedAt : new Date())
      }
    } finally {
      subscription.poll = undefined
      this.pump()
    }
  }

  private noteAnswer(subscription: PolledSubscription): void {
    if (subscription.logged) {
      this.logger.info('Receiving from Pub/Sub again', {
        subscription: subscription.name
      })
    }
    subscription.logged = undefined
    subscription.failures = 0
    this.pollHealth.answered(subscription.name)
  }

  private noteFailure(
    subscription: PolledSubscription,
    error: unknown,
    since: Date
  ): void {
    const { name, failures } = subscription
    this.logFailure(subscription, error)
    this.pollHealth.failed(name, error, since)
    subscription.failures++
    // A poll that waits wouldn't show whether it works again
    subscription.isQuickNext = true
    subscription.retryTimer = setTimeout(
      () => {
        subscription.retryTimer = undefined
        this.pump()
      },
      Math.min(MIN_RETRY_MS * 2 ** failures, MAX_RETRY_MS) *
        (0.5 + Math.random() / 2)
    )
  }

  /**
   * Logs an outage once, by the queue. Google closes connections now and then, so one failure isn't an outage. A subscription
   * that can't be polled is logged at once.
   */
  private logFailure(subscription: PolledSubscription, error: unknown): void {
    const { name, isQueue, failures, logged } = subscription
    const kind = isConnectionProblem(error) ? 'unanswered' : 'refused'
    const isNews =
      logged !== kind && (kind === 'refused' || (isQueue && failures > 0))
    if (isNews) {
      subscription.logged = kind
    }
    this.logger[isNews ? 'error' : 'debug'](
      'Could not receive from Pub/Sub. It will be tried again until it works.',
      {
        subscription: name,
        error: serializeError(
          explainIfDenied(error, 'roles/pubsub.subscriber', name)
        )
      }
    )
  }

  /**
   * Takes in a message that a poll returned
   */
  private receive(
    subscription: PolledSubscription,
    message: GooglePubSubMessage
  ): void {
    const delivery = readDelivery(message, subscription.isQueue)
    if (!message.deliveryAttempt) {
      this.logMissingCount(subscription.name)
    }
    const received = { message, delivery }
    const leftMs = delivery.dueAt ? delivery.dueAt - Date.now() : 0
    if (!this.isStarted) {
      this.track(this.putBack(received))
    } else if (leftMs > WAIT_LOCALLY_MS) {
      this.track(this.hide(received, leftMs))
    } else {
      this.buffer(subscription, received, Math.max(0, leftMs))
    }
  }

  /**
   * Has a copy delivered again once it's due. Pub/Sub counts that as a delivery, so that it's only done once for each copy, and
   * then with a new one.
   */
  private async hide(
    received: ReceivedMessage,
    leftMs: Milliseconds
  ): Promise<void> {
    const { message } = received
    if (message.deliveryAttempt > 1) {
      await this.putBack(received)
      return
    }
    try {
      await this.settler.hold(message, Math.min(leftMs, this.maxHoldMs))
    } catch (error) {
      this.logger.debug(
        'Could not hide a message until it is due. Pub/Sub delivers it again before that.',
        {
          messageId: message.attributes.messageId,
          error: serializeError(error)
        }
      )
    }
  }

  /**
   * Keeps a message for a worker. It's renewed meanwhile, and put back for another instance if no worker is free for as long
   * as its lease.
   */
  private buffer(
    subscription: PolledSubscription,
    received: ReceivedMessage,
    leftMs: Milliseconds
  ): void {
    const buffered: BufferedMessage = {
      ...received,
      readySince: performance.now() + leftMs,
      timer: undefined
    }
    const { leaseMs } = this.settler
    const renew = () => {
      buffered.timer = setTimeout(() => {
        if (performance.now() - buffered.readySince >= leaseMs) {
          subscription.ready.splice(subscription.ready.indexOf(buffered), 1)
          this.track(this.putBack(buffered))
          return
        }
        this.track(this.renew(buffered))
        renew()
      }, leaseMs / 3)
    }
    renew()
    if (!leftMs) {
      subscription.ready.push(buffered)
      return
    }
    subscription.waiting.add(buffered)
    setTimeout(() => {
      // Unless it was put back when the receiver stopped
      if (this.isStarted && subscription.waiting.delete(buffered)) {
        subscription.ready.push(buffered)
        this.pump()
      }
    }, leftMs)
  }

  private async renew({ message }: ReceivedMessage): Promise<void> {
    try {
      await this.settler.hold(message, this.settler.leaseMs)
    } catch (error) {
      this.logger.debug('Could not renew a message that waits for a worker', {
        messageId: message.attributes.messageId,
        error: serializeError(error)
      })
    }
  }

  /**
   * Puts back a message that wasn't handled, with its counts and its delay as they were
   */
  private async putBack({ message, delivery }: ReceivedMessage): Promise<void> {
    const { failedAttempts, abandonedDeliveries, dueAt } = delivery
    const isDue = !dueAt || dueAt <= Date.now()
    try {
      await this.settler.putBack(message, 'a message', {
        failedAttempts,
        abandonedDeliveries: isDue
          ? (abandonedDeliveries ?? delivery.carriedAbandonedDeliveries)
          : delivery.carriedAbandonedDeliveries,
        dueAt: isDue ? undefined : dueAt
      })
    } catch (error) {
      this.logger.warn(
        'Could not put back a message that was not handled. Pub/Sub delivers it again once its lease ends.',
        {
          messageId: message.attributes.messageId,
          error: serializeError(error)
        }
      )
    }
  }

  private logMissingCount(subscription: string): void {
    if (this.hasLoggedMissingCount) {
      return
    }
    this.hasLoggedMissingCount = true
    this.logger.error(
      "Pub/Sub doesn't count how often it delivers messages, so one that stops the process each time isn't dead-lettered",
      {
        subscription,
        help: "Provision the service again, so that its subscriptions have a dead letter policy. Then check that Google's own account in the project, service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com, has the two roles that `bus provision --permissions` prints for it."
      }
    )
  }

  /**
   * Has `stop()` wait for work that never rejects
   */
  private track(work: Promise<void>): void {
    this.work.add(work)
    // Not waited for here, and it can't reject
    void work.finally(() => this.work.delete(work))
  }
}
