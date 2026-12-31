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
import { MAX_HOLD_MS } from './max-hold'
import { PollHealth } from './poll-health'
import {
  explainIfDenied,
  hasCode,
  isConnectionProblem,
  StatusCode
} from './pubsub-error'
import { WorkerPace } from './worker-pace'

/**
 * How long a poll waits for a message. That of the queue is shorter, since a quick one follows it, which shows that Pub/Sub
 * still answers. Google itself answers a poll after 20 seconds without a message.
 */
const POLL_MS: Milliseconds = 90_000
const QUEUE_POLL_MS: Milliseconds = 25_000

/**
 * How long a poll that doesn't wait for a message may take. Google takes 2 to 4 seconds to say that there's none.
 */
const QUICK_POLL_MS: Milliseconds = 15_000

/**
 * How long a poll that reads ahead may take. Its answer can be 10 MB.
 */
const READ_AHEAD_POLL_MS: Milliseconds = 30_000

/**
 * How much work is read ahead: what the workers get through in this time, at their pace. A poll takes Google up to a second or
 * so, even when there are many messages. What's read ahead isn't there for other instances, so it can't be much more.
 */
const READ_AHEAD_MS: Milliseconds = 2_000

/**
 * The most messages that are read ahead, and the most bytes they may have together, going by the last ones
 */
const MAX_READ_AHEAD = 1_500
const MAX_READ_AHEAD_BYTES = 32_000_000

/**
 * How many polls can read ahead at once, for one subscription and for all of them. They share a connection, which takes 100
 * requests at a time. Google takes about a second to answer one, with only some of the messages it has, so that several small
 * ones get many more than a large one.
 */
const MAX_POLLS_PER_SUBSCRIPTION = 24
const MAX_READ_AHEAD_POLLS = 72

/**
 * What a poll that reads ahead asks for
 */
const MIN_MESSAGES_PER_POLL = 10
const MAX_MESSAGES_PER_POLL = 100

/**
 * How many times as many polls there can be once one of them found enough
 */
const GROWTH = 4

/**
 * There's a backlog if a poll finds a message this soon, since one for a message that's still to be sent waits longer
 */
const BACKLOG_WITHIN_MS: Milliseconds = 2_000

/**
 * The same for the first poll, which Google takes longer to answer
 */
const FIRST_BACKLOG_WITHIN_MS: Milliseconds = 5_000

/**
 * The longest a message waits here for a worker before it's put back for another instance
 */
const MAX_WAIT_MS: Milliseconds = 10_000

/**
 * How many abandoned deliveries make a message one that doesn't wait here for a worker. It may be what stops the process, or be
 * abandoned once more by one that does, until it's dead-lettered for that.
 */
const SUSPECT_AFTER = 2

/**
 * How long such a message is put back for, so that it only comes back once its original is certainly gone. If it stopped the
 * process before that, there would be two.
 */
const SUSPECT_DELAY_MS: Milliseconds = 5_000

/**
 * How long polls of a backlog can still take once the transport stops. Pub/Sub can have picked their messages already, which
 * nobody would get until their lease ended. One that reads ahead is answered within 3.5 seconds, even if there's no message.
 */
const LAST_ANSWER_MS: Milliseconds = 2_000
const LAST_READ_AHEAD_MS: Milliseconds = 4_000

/**
 * How long to wait after a poll failed, which doubles each time
 */
const MIN_RETRY_MS: Milliseconds = 250
const MAX_RETRY_MS: Milliseconds = 5_000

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
  isRenewing: boolean
}

/**
 * A subscription that's polled
 */
interface PolledSubscription {
  readonly name: string
  readonly index: number
  readonly isQueue: boolean
  /**
   * What ends the poll that waits for the next message, if there's one
   */
  poll: AbortController | undefined
  /**
   * Whether that poll shouldn't wait next time
   */
  isQuickNext: boolean
  /**
   * The polls that read ahead, with how many messages each asked for
   */
  readonly readAheadPolls: Map<AbortController, number>
  /**
   * How many of those there can be, which is 0 while there's no backlog
   */
  maxReadAheadPolls: number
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
 * Receives the service's messages. One poll for each subscription waits for its next message while a worker could take it soon.
 * Once a subscription turns out to have a backlog, others read ahead for as much as the workers get through in 2 seconds.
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
  /**
   * The subscription that last read ahead first, so that each gets its turn when there are more than can
   */
  private lastAhead = 0
  private readonly readers: ((message: ReceivedMessage | undefined) => void)[] =
    []
  private pace = new WorkerPace()
  private bufferedBytes = 0
  /**
   * How many times suspects are being put back at the moment
   */
  private suspectsLeaving = 0
  private averageBytes = 1_000
  private startedAt = -Infinity
  private keepingTimer: NodeJS.Timeout | undefined
  /**
   * What `stop()` waits for: polls, and putting back what can't be handled yet
   */
  private readonly work = new Set<Promise<void>>()
  private readonly pollHealth: PollHealth
  private hasLoggedMissingCount = false

  /**
   * @param retentionMs how long Pub/Sub keeps a message that isn't handled
   */
  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly settler: GooglePubSubSettler,
    private readonly logger: Logger,
    private readonly retentionMs: Milliseconds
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
      // Shows at once whether it can be received from
      isQuickNext: index === 0,
      readAheadPolls: new Map(),
      maxReadAheadPolls: 0,
      failures: 0,
      logged: undefined,
      retryTimer: undefined,
      ready: [],
      waiting: new Set()
    }))
    this.lastServed = 0
    this.pace = new WorkerPace()
    this.bufferedBytes = 0
    this.startedAt = performance.now()
    this.isStarted = true
    this.keepingTimer = setInterval(
      () => this.keepBuffered(),
      this.settler.leases.leaseMs / 6
    )
  }

  /**
   * Waits for a message
   * @returns the message, or `undefined` once it's stopped
   */
  async next(): Promise<ReceivedMessage | undefined> {
    if (!this.isStarted) {
      return undefined
    }
    this.pace.asked()
    return new Promise(resolve => {
      this.readers.push(resolve)
      this.pump()
    })
  }

  /**
   * Ends the polls and the reads that are waiting, and puts back the messages that weren't read. Polls that are about to be
   * answered get a moment for that.
   */
  async stop(): Promise<void> {
    if (!this.isStarted) {
      return
    }
    const waiting = this.subscriptions.flatMap(({ poll, maxReadAheadPolls }) =>
      poll && maxReadAheadPolls ? [poll] : []
    )
    const readingAhead = this.subscriptions.flatMap(({ readAheadPolls }) => [
      ...readAheadPolls.keys()
    ])
    const messages = this.end(new Set([...waiting, ...readingAhead]))
    const abortAfter = (polls: AbortController[], ms: Milliseconds) =>
      setTimeout(() => polls.forEach(controller => controller.abort()), ms)
    const timers = [
      abortAfter(waiting, LAST_ANSWER_MS),
      abortAfter(readingAhead, LAST_READ_AHEAD_MS)
    ]
    await this.putBackAll(messages)
    while (this.work.size) {
      await Promise.all(this.work)
    }
    timers.forEach(clearTimeout)
  }

  /**
   * Ends the polls and the reads that are waiting, and leaves what wasn't read for Pub/Sub to deliver again
   */
  halt(): void {
    this.end(new Set()).forEach(({ message }) =>
      this.settler.leases.end(message)
    )
    this.subscriptions.forEach(({ readAheadPolls }) =>
      readAheadPolls.forEach((_, controller) => controller.abort())
    )
  }

  /**
   * @param answering the polls that aren't ended yet
   * @returns the messages that weren't read
   */
  private end(answering: Set<AbortController>): ReceivedMessage[] {
    if (!this.isStarted) {
      return []
    }
    this.isStarted = false
    clearInterval(this.keepingTimer)
    this.readers.splice(0).forEach(resolve => resolve(undefined))
    return this.subscriptions.flatMap(subscription => {
      const { poll, readAheadPolls, ready, waiting } = subscription
      clearTimeout(subscription.retryTimer)
      const polls = [...(poll ? [poll] : []), ...readAheadPolls.keys()]
      polls
        .filter(controller => !answering.has(controller))
        .forEach(controller => controller.abort())
      const messages = [...ready.splice(0), ...waiting]
      waiting.clear()
      return messages
    })
  }

  /**
   * Gives messages to the readers that wait, and polls for more
   */
  private pump(): void {
    if (!this.isStarted) {
      return
    }
    if (this.settler.isCareful) {
      this.putBackSuspects()
    }
    while (this.readers.length) {
      const message = this.takeNext()
      if (!message) {
        break
      }
      this.pace.given()
      this.readers.shift()!(message)
    }
    this.pollForMore()
  }

  private takeNext(): BufferedMessage | undefined {
    const { length } = this.subscriptions
    // Others can still be on their way, or not be gone yet, and would be abandoned with it
    const mustWait =
      this.suspectsLeaving > 0 ||
      this.subscriptions.some(({ readAheadPolls }) => readAheadPolls.size)
    for (let offset = 1; offset <= length; offset++) {
      const index = (this.lastServed + offset) % length
      const { ready } = this.subscriptions[index]
      while (true) {
        const next = mustWait ? ready.findIndex(each => !isSuspect(each)) : 0
        const [message] = next < 0 ? [] : ready.splice(next, 1)
        if (!message) {
          break
        }
        this.bufferedBytes -= message.message.data.length
        if (this.settler.leases.remainingMs(message.message)) {
          this.lastServed = index
          return message
        }
        this.drop(message)
      }
    }
    return undefined
  }

  /**
   * Puts back the messages that were abandoned several times and that no worker is free for. Until they're gone none is given to
   * a worker, since it could stop the process.
   */
  private putBackSuspects(): void {
    let free = this.suspectsLeaving ? 0 : this.readers.length
    const suspects = this.subscriptions.flatMap(({ ready }) => {
      const found = ready.filter(each => isSuspect(each) && --free < 0)
      found.forEach(message => {
        ready.splice(ready.indexOf(message), 1)
        this.bufferedBytes -= message.message.data.length
      })
      return found
    })
    if (!suspects.length) {
      return
    }
    this.suspectsLeaving++
    this.track(
      this.putBackAll(suspects, SUSPECT_DELAY_MS).finally(() => {
        this.suspectsLeaving--
        this.pump()
      })
    )
  }

  /**
   * Leaves a message that couldn't be renewed in time to whoever Pub/Sub delivers it to now
   */
  private drop({ message }: ReceivedMessage): void {
    this.settler.leases.end(message)
    this.logger.debug(
      'A message waited here until its lease ended, so Pub/Sub delivers it again',
      { messageId: message.attributes.messageId }
    )
  }

  /**
   * Whether a message that was abandoned several times waits here until no poll reads ahead. More of those would keep it, and
   * whatever makes it careful, here for as long as there's a backlog.
   */
  private isKeptWaitingByReads(): boolean {
    return (
      this.settler.isCareful &&
      this.subscriptions.some(({ ready }) => ready.some(isSuspect))
    )
  }

  private pollForMore(): void {
    const free = this.readers.length
    const ahead = this.settler.isCareful
      ? 0
      : Math.min(
          MAX_READ_AHEAD,
          Math.floor(this.pace.countIn(READ_AHEAD_MS, free + this.pace.busy))
        )
    const { subscriptions } = this
    const readyCount = subscriptions.filter(({ ready }) => ready.length).length
    // Subscriptions take turns, so a worker gets to the message of any of them within the time that's read ahead
    const isWanted = free > 0 || readyCount < ahead
    let backlogCount = 0
    let readAheadPollCount = 0
    let askedCount = 0
    for (const subscription of subscriptions) {
      const { poll, retryTimer, ready, readAheadPolls } = subscription
      if (isWanted && !poll && !retryTimer && !ready.length) {
        this.track(this.pollForNext(subscription))
      }
      backlogCount += subscription.maxReadAheadPolls ? 1 : 0
      readAheadPollCount += readAheadPolls.size
      askedCount += sum(readAheadPolls.values())
    }
    if (!backlogCount || this.isKeptWaitingByReads()) {
      return
    }
    let bytesLeft =
      MAX_READ_AHEAD_BYTES - this.bufferedBytes - askedCount * this.averageBytes
    const share = Math.ceil((free + ahead) / backlogCount)
    const pollSize = Math.min(
      MAX_MESSAGES_PER_POLL,
      Math.max(
        MIN_MESSAGES_PER_POLL,
        Math.ceil(share / MAX_POLLS_PER_SUBSCRIPTION)
      )
    )
    const first = this.lastAhead + 1
    for (let offset = 0; offset < subscriptions.length; offset++) {
      const index = (first + offset) % subscriptions.length
      const subscription = subscriptions[index]
      const { ready, waiting, readAheadPolls, maxReadAheadPolls } = subscription
      let left =
        share -
        ready.length -
        waiting.size -
        sum(readAheadPolls.values()) -
        // What the other poll gets would have no worker, and be abandoned if one of the others stops the process
        (this.settler.isCareful && subscription.poll ? 1 : 0)
      while (
        readAheadPolls.size < maxReadAheadPolls &&
        readAheadPollCount < MAX_READ_AHEAD_POLLS &&
        // Rather than one for each message that's handled, unless a worker has nothing to do
        left >= (free ? 1 : Math.min(pollSize, share / 4))
      ) {
        const maxMessages = Math.min(
          left,
          pollSize,
          Math.floor(bytesLeft / this.averageBytes)
        )
        if (maxMessages < 1) {
          return
        }
        this.track(this.readAhead(subscription, maxMessages))
        this.lastAhead = index
        readAheadPollCount++
        left -= maxMessages
        bytesLeft -= maxMessages * this.averageBytes
      }
    }
  }

  /**
   * Waits for the next message of a subscription. Google answers a poll for one message sooner than one for several, for which
   * it waits a moment for more.
   */
  private async pollForNext(subscription: PolledSubscription): Promise<void> {
    const { name, index, isQueue, isQuickNext: isQuick } = subscription
    const controller = new AbortController()
    subscription.poll = controller
    const startedAt = new Date()
    const beganAt = performance.now()
    try {
      const messages = await this.pull(
        this.clients.pollerFor(index),
        name,
        1,
        isQuick,
        isQuick ? QUICK_POLL_MS : isQueue ? QUEUE_POLL_MS : POLL_MS,
        controller
      )
      subscription.isQuickNext = false
      this.noteAnswer(subscription)
      const isBacklog =
        performance.now() - beganAt < BACKLOG_WITHIN_MS ||
        performance.now() - this.startedAt < FIRST_BACKLOG_WITHIN_MS
      if (messages.length && isBacklog) {
        subscription.maxReadAheadPolls ||= 1
      }
      this.receiveAll(
        subscription,
        messages,
        // It isn't known for how long the answer was under way
        Math.max(beganAt, performance.now() - this.settler.leases.leaseMs / 10)
      )
    } catch (error) {
      if (!this.isStarted || controller.signal.aborted) {
        return
      }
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

  /**
   * Gets several messages of a subscription with a backlog. There are more such polls while they find many, and fewer once they
   * find none.
   */
  private async readAhead(
    subscription: PolledSubscription,
    maxMessages: number
  ): Promise<void> {
    const { name, readAheadPolls } = subscription
    const controller = new AbortController()
    readAheadPolls.set(controller, maxMessages)
    const beganAt = performance.now()
    try {
      const messages = await this.pull(
        this.clients.readAheadPoller,
        name,
        maxMessages,
        true,
        READ_AHEAD_POLL_MS,
        controller
      )
      this.noteAnswer(subscription)
      if (!messages.length) {
        subscription.maxReadAheadPolls >>= 1
      } else if (messages.length >= maxMessages / 2) {
        subscription.maxReadAheadPolls = Math.min(
          MAX_POLLS_PER_SUBSCRIPTION,
          Math.max(1, subscription.maxReadAheadPolls * GROWTH)
        )
      }
      this.receiveAll(subscription, messages, beganAt)
    } catch (error) {
      // The poll for the next message finds out whether it's an outage
      subscription.maxReadAheadPolls = 0
      if (this.isStarted && !controller.signal.aborted) {
        this.logger.debug('Could not read ahead from Pub/Sub', {
          subscription: name,
          error: serializeError(error)
        })
      }
    } finally {
      readAheadPolls.delete(controller)
      this.pump()
    }
  }

  private async pull(
    client: ReturnType<GooglePubSubClients['pollerFor']>,
    subscription: string,
    maxMessages: number,
    isQuick: boolean,
    timeoutMs: Milliseconds,
    controller: AbortController
  ): Promise<GooglePubSubMessage[]> {
    const [{ receivedMessages }] = await this.clients.request(
      'answer a poll',
      // Only so that a poll which is refused no answer ends too. The deadline comes first.
      timeoutMs + 1_000,
      async options =>
        client.pull(
          {
            subscription,
            maxMessages,
            ...(isQuick ? { returnImmediately: true } : {})
          },
          { ...options, timeout: timeoutMs }
        ),
      { retries: false, controller }
    )
    return (receivedMessages ?? []).map(message =>
      toGooglePubSubMessage(subscription, message)
    )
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
    const { name, isQueue, failures } = subscription
    this.logFailure(subscription, error)
    this.pollHealth.failed(name, error, since, isQueue)
    subscription.failures++
    subscription.maxReadAheadPolls = 0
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
        ),
        ...(hasCode(error, StatusCode.NotFound)
          ? { help: 'Run `bus provision` to create the subscription again.' }
          : {})
      }
    )
  }

  /**
   * Takes in the messages that a poll returned
   * @param heldSince a time at which Pub/Sub hadn't sent them yet
   */
  private receiveAll(
    subscription: PolledSubscription,
    messages: GooglePubSubMessage[],
    heldSince: number
  ): void {
    if (!messages.length) {
      return
    }
    this.averageBytes = Math.max(
      1_000,
      (this.averageBytes +
        sum(messages.map(({ data }) => data.length)) / messages.length) /
        2
    )
    messages.forEach(message => {
      this.settler.leases.begin(message, heldSince)
      this.receive(subscription, message)
    })
  }

  private receive(
    subscription: PolledSubscription,
    message: GooglePubSubMessage
  ): void {
    const delivery = readDelivery(message, subscription.isQueue)
    if (!message.deliveryAttempt) {
      this.logMissingCount(subscription.name)
    }
    if (delivery.abandonedDeliveries) {
      this.settler.beCareful()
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
   * then with a new one. A new one is also needed if Pub/Sub may not keep this one until then, since hiding it doesn't make
   * it keep it for longer.
   */
  private async hide(
    received: ReceivedMessage,
    leftMs: Milliseconds
  ): Promise<void> {
    const { message } = received
    const keptMs = message.publishedAt.getTime() + this.retentionMs - Date.now()
    const holdMs = Math.min(leftMs, MAX_HOLD_MS, keptMs / 2)
    if (message.deliveryAttempt > 1 || holdMs < WAIT_LOCALLY_MS) {
      await this.putBack(received)
      return
    }
    try {
      await this.settler.hide(message, holdMs)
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
   * Keeps a message for a worker
   */
  private buffer(
    subscription: PolledSubscription,
    received: ReceivedMessage,
    leftMs: Milliseconds
  ): void {
    const { ready, waiting } = subscription
    const buffered: BufferedMessage = {
      ...received,
      readySince: performance.now() + leftMs,
      isRenewing: false
    }
    this.bufferedBytes += received.message.data.length
    if (!leftMs) {
      ready.push(buffered)
      return
    }
    waiting.add(buffered)
    setTimeout(() => {
      // Unless it was put back when the receiver stopped
      if (waiting.delete(buffered)) {
        ready.push(buffered)
        this.pump()
      }
    }, leftMs)
  }

  /**
   * Renews the messages that wait for a worker, and puts back those that have waited for too long, for another instance
   */
  private keepBuffered(): void {
    const { leases } = this.settler
    const maxWaitMs = Math.min(leases.leaseMs, MAX_WAIT_MS)
    const now = performance.now()
    const late: BufferedMessage[] = []
    for (const { ready, waiting } of this.subscriptions) {
      // The first ones have waited for longest
      while (ready.length && now - ready[0].readySince >= maxWaitMs) {
        const message = ready.shift()!
        this.bufferedBytes -= message.message.data.length
        late.push(message)
      }
      for (const message of [...ready, ...waiting]) {
        if (leases.remainingMs(message.message) < leases.leaseMs * 0.6) {
          this.track(this.renew(message))
        }
      }
    }
    if (late.length) {
      this.track(this.putBackAll(late))
    }
  }

  private async renew(buffered: BufferedMessage): Promise<void> {
    if (buffered.isRenewing) {
      return
    }
    const { message } = buffered
    buffered.isRenewing = true
    try {
      await this.settler.renew(message)
    } catch (error) {
      this.logger.debug('Could not renew a message that waits for a worker', {
        messageId: message.attributes.messageId,
        error: serializeError(error)
      })
    } finally {
      buffered.isRenewing = false
    }
  }

  /**
   * @param delayMs how long until they can be received again
   */
  private async putBackAll(
    messages: ReceivedMessage[],
    delayMs: Milliseconds = 0
  ): Promise<void> {
    // They share requests
    await Promise.all(
      messages.map(async message => this.putBack(message, delayMs))
    )
  }

  /**
   * Puts back a message that wasn't handled, with its counts and its delay as they were
   */
  private async putBack(
    { message, delivery }: ReceivedMessage,
    delayMs: Milliseconds = 0
  ): Promise<void> {
    const { failedAttempts, abandonedDeliveries, dueAt } = delivery
    const isDue = !dueAt || dueAt <= Date.now()
    try {
      await this.settler.putBack(
        message,
        'a message',
        {
          failedAttempts,
          abandonedDeliveries: isDue
            ? (abandonedDeliveries ?? delivery.carriedAbandonedDeliveries)
            : delivery.carriedAbandonedDeliveries,
          dueAt: isDue ? (delayMs ? Date.now() + delayMs : undefined) : dueAt
        },
        { isLast: true, isUnread: true }
      )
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

const isSuspect = ({ delivery }: ReceivedMessage): boolean =>
  (delivery.abandonedDeliveries ?? 0) >= SUSPECT_AFTER

const sum = (values: Iterable<number>): number => {
  let total = 0
  for (const value of values) {
    total += value
  }
  return total
}
