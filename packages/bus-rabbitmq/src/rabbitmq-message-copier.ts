import {
  createMessageFailure,
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { Channel, Message as RabbitMqMessage } from 'amqplib'
import {
  DEAD_LETTER_PENDING_HEADER,
  FAILED_ATTEMPTS_HEADER,
  findLongProperties,
  fitDeadLetterHeaders,
  fitRetryHeaders,
  pendingFailureOf,
  withoutBrokerHeaders
} from './copy-headers'
import {
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason,
  RabbitMqTopologyRefused
} from './error'
import { DEFAULT_EXCHANGE, OutgoingRabbitMqMessage } from './rabbitmq-publisher'
import { toRetryDelay, toRetryQueueDelay } from './retry-delay'

/**
 * How long a message that can't be dead-lettered waits before the next try
 */
const DEAD_LETTER_RETRY_DELAY_MS: Milliseconds = 30_000

/**
 * How long to wait before putting a message back on the service queue, when no other queue took it
 */
const COPY_REFUSED_PAUSE_MS: Milliseconds = 5_000

/**
 * How long a message waits when the transport stops and nothing else would keep it: the dead letter queue refused it, and
 * the service queue is missing. When it's due, the service queue has to be back.
 */
const LAST_RESORT_DELAY_MS: Milliseconds = 7 * 24 * 60 * 60 * 1_000

/**
 * How often to log that waiting dead letters are still refused, at most
 */
const STILL_REFUSED_LOG_INTERVAL_MS: Milliseconds = 60_000

/**
 * What to check when a dead letter has to wait. RabbitMQ doesn't tell anyone when it drops a message that way.
 */
const CHECK_QUEUES =
  'Check that the dead letter queue exists and is not full, and that the service queue does not have x-overflow set to reject-publish: if it is full when the wait ends, RabbitMQ drops the message'

/**
 * A copy of a received message to make before it's acked
 */
interface RabbitMqCopy {
  queue: string
  headers: Record<string, unknown>
  /**
   * How long it stays in the queue, in milliseconds
   */
  expiration?: string
  /**
   * How long to wait before this copy, when the one before it was refused. Stopping the transport ends the wait.
   */
  pauseMs?: Milliseconds
  /**
   * Whether to make this copy, given why the first was refused. It's always made without this.
   */
  isFor?: (refusal: unknown) => boolean
  /**
   * Whether the message is dead-lettered instead if the transport stops while this copy waits for the topology
   */
  isRetry?: boolean
  /**
   * Whether it's made even if the service queue may be missing
   */
  isLastResort?: boolean
  /**
   * Declares or checks the queue
   */
  prepare?: () => Promise<void>
}

/**
 * What the copier needs from the transport
 */
export interface RabbitMqCopierTransport {
  /**
   * Sends a copy, and resolves once the broker confirms it, or without sending it once it isn't needed
   */
  publishCopy(
    copy: OutgoingRabbitMqMessage,
    isNeeded: () => boolean
  ): Promise<void>
  /**
   * Whether the channel a message was received on is still open. Once it isn't, the broker delivers the message again.
   */
  canSettle(message: RabbitMqMessage): boolean
  /**
   * Acks or nacks a message on the channel it was received on, or logs that it's stale if that has closed
   */
  settle(
    message: RabbitMqMessage,
    action: string,
    settle: (channel: Channel) => void
  ): void
  /**
   * Checks or declares the retry queue a message is about to be copied to
   */
  prepareRetryQueue(message: RabbitMqMessage, queue: string): Promise<void>
  /**
   * Has a queue checked or declared again before it's next used
   */
  forgetQueue(queue: string): void
  /**
   * Whether the transport declares queues at runtime, because the bus provisioned at startup
   */
  declaresQueues(): boolean
  /**
   * Declares every queue again, or if the broker refuses that, only the dead letter queue
   */
  restoreQueues(): Promise<void>
  pauseUnlessStopped(delay: Milliseconds): Promise<void>
  /**
   * Aborted when the transport stops. Starting it again replaces it.
   */
  stopSignal(): AbortSignal
  /**
   * When to stop waiting for a copy once it has stopped, as a timestamp in milliseconds
   * @param startedAt when the copy began
   */
  stopDeadline(startedAt: number): number
  /**
   * Whether a received message is lost unless a copy of it is kept, because it stopped while its queue may be missing
   */
  mayLoseOriginals(): boolean
}

/**
 * Reads the `$name` of a received message, for errors
 */
const messageNameOf = ({ content }: RabbitMqMessage): string | undefined => {
  try {
    const message = JSON.parse(content.toString()) as Message | null
    return typeof message?.$name === 'string' ? message.$name : undefined
  } catch {
    return undefined
  }
}

/**
 * Retries and dead-letters received messages, by copying each to another queue and acking it once the broker confirms the
 * copy, so that it's always on at least one queue
 */
export class RabbitMqMessageCopier {
  // Tests shorten these
  private deadLetterRetryDelayMs = DEAD_LETTER_RETRY_DELAY_MS
  private copyRefusedPauseMs = COPY_REFUSED_PAUSE_MS
  /**
   * How many waiting dead letters were refused again since that was last logged
   */
  private stillRefused = { count: 0, loggedAt: 0 }

  /**
   * @param transport what it needs from the transport
   * @param queues the names of the transport's queues. A retry queue's name adds its delay to `retryQueue`.
   * @param logger the transport's logger
   */
  constructor(
    private readonly transport: RabbitMqCopierTransport,
    private readonly queues: {
      serviceQueue: string
      deadLetterQueue: string
      retryQueue: string
    },
    private readonly logger: Logger
  ) {}

  /**
   * Copies a message to the retry queue for its delay, then acks it. If its headers leave no room to count another
   * attempt, it's dead-lettered instead.
   * @param message the message to retry
   * @param retryDelay how long until it's redelivered, in milliseconds
   * @param attempt how many times handling it has failed, with this one
   */
  async retry(
    message: RabbitMqMessage,
    retryDelay: Milliseconds,
    attempt: number
  ): Promise<void> {
    const meta = {
      attempt,
      messageId: message.properties.messageId
    }

    const delay = toRetryDelay(retryDelay)
    const retryQueue = this.retryQueueFor(delay)

    // A replayed dead letter carries the failure metadata of its last failure, which is stale once it's retried
    const {
      [FAILURE_HEADER]: _staleFailure,
      [DEAD_LETTER_PENDING_HEADER]: _stalePending,
      ...received
    } = message.properties.headers ?? {}
    const headers = fitRetryHeaders({
      ...received,
      [FAILED_ATTEMPTS_HEADER]: attempt
    })
    if (!headers) {
      this.logger.warn(
        'The headers of a message leave no room to retry it. It will be sent to the dead letter queue',
        meta
      )
      await this.deadLetter(
        message,
        createMessageFailure(
          new RabbitMqMessageNotConfirmed(
            messageNameOf(message),
            message.properties.messageId as string | undefined,
            retryQueue,
            RabbitMqNotConfirmedReason.Refused,
            false,
            new RangeError('Its headers leave no room to retry it'),
            true
          ),
          {
            failedAttempts: attempt,
            endpoint: this.queues.serviceQueue,
            messageId: message.properties.messageId as string | undefined
          }
        )
      )
      return
    }
    this.logger.debug('Returning message', { ...meta, delay, retryQueue })
    try {
      await this.copyThenAck(
        message,
        'returned',
        [this.retryCopy(message, delay, headers), this.lastCopy(headers)].map(
          copy => ({ ...copy, isRetry: true })
        ),
        (error, { queue }) =>
          this.logger.error(
            'The retry queue refused a message, so it was put at the back of the service queue to be retried without its delay. Check that the queue exists',
            { ...meta, retryQueue, queue, error: serializeError(error) }
          )
      )
    } catch (error) {
      if (!(error instanceof RabbitMqTopologyRefused)) {
        throw error
      }
      // Its own queue may be gone, so it can't be left there either
      this.logger.warn(
        'The bus stopped before a message could be retried, as its service queue may be missing. It will be sent to the dead letter queue',
        { ...meta, error: serializeError(error) }
      )
      await this.deadLetter(
        message,
        createMessageFailure(error, {
          failedAttempts: attempt,
          endpoint: this.queues.serviceQueue,
          messageId: message.properties.messageId as string | undefined
        })
      )
    }
  }

  /**
   * Copies a message to the dead letter queue with its failure metadata, then acks it. The `failedAttempts` header is
   * left off the copy.
   *
   * If the queue refuses it, such as when it's missing or full, the copy waits in a retry queue and `readNextMessage`
   * tries again, without the handler running.
   */
  async deadLetter(
    rawMessage: RabbitMqMessage,
    failure: MessageFailure
  ): Promise<void> {
    const {
      // The attempt count is in the failure metadata, and leaving it off lets a replayed message start again
      [FAILED_ATTEMPTS_HEADER]: _failedAttempts,
      [DEAD_LETTER_PENDING_HEADER]: _pending,
      ...received
    } = rawMessage.properties.headers ?? {}
    const isPending = !!pendingFailureOf(rawMessage.properties.headers ?? {})
    // Headers that are too large would make the broker close the connection
    const fitted = fitDeadLetterHeaders(
      // The broker added its own while the message waited
      isPending ? withoutBrokerHeaders(received) : received,
      failure
    )
    if (!fitted) {
      await this.keepWithoutFailure(rawMessage, failure)
      return
    }
    const { headers, dropped } = fitted
    const { messageId } = rawMessage.properties
    if (dropped.length) {
      this.logger.warn(
        "Some headers of a message were left out of its dead letter, as they don't fit with its failure or can't be sent again",
        { messageId, droppedHeaders: dropped }
      )
    }
    const { deadLetterQueue } = this.queues
    await this.copyThenAck(
      rawMessage,
      'dead-lettered',
      [
        { queue: deadLetterQueue, headers },
        ...(this.transport.declaresQueues()
          ? [
              {
                queue: deadLetterQueue,
                headers,
                isFor: (refusal: unknown) =>
                  refusal instanceof EndpointNotFound,
                prepare: async () => this.transport.restoreQueues()
              }
            ]
          : []),
        ...this.waitingCopies(rawMessage, {
          // The broker adds its own again while it waits, and they shouldn't add up
          ...withoutBrokerHeaders(headers),
          [DEAD_LETTER_PENDING_HEADER]: failure.failedAt
        })
      ],
      (error, { queue, expiration }) => {
        if (queue === deadLetterQueue) {
          this.logger.warn(
            'The dead letter queue was missing, so it was declared again',
            { messageId, deadLetterQueue }
          )
        } else if (isPending) {
          this.logStillRefused(error)
        } else {
          this.logger.error(
            `The dead letter queue refused a message, so the message waits and is tried again until the queue takes it. Its handler will not run again. ${CHECK_QUEUES}`,
            {
              messageId,
              deadLetterQueue,
              waitsIn: queue,
              retryDelay: expiration && Number(expiration),
              failure,
              error: serializeError(error)
            }
          )
        }
      }
    )
  }

  /**
   * Keeps a message that can't be dead-lettered, because what a replay needs leaves no room for its failure. It's copied
   * to a retry queue as it was, so that it doesn't hold up the messages behind it. Only another client, or a version
   * that allowed larger headers, can have sent it.
   */
  private async keepWithoutFailure(
    rawMessage: RabbitMqMessage,
    failure: MessageFailure
  ): Promise<void> {
    const { messageId } = rawMessage.properties
    const headers = fitRetryHeaders(
      withoutBrokerHeaders(rawMessage.properties.headers ?? {})
    )
    this.logger.error(
      'The headers of a message leave no room to dead-letter it, so it waits in a retry queue, and its handler will run again',
      { messageId, retryDelay: this.deadLetterRetryDelayMs, failure }
    )
    if (!headers) {
      // No copy of it can be sent. Without the pause its handler would run again straight away.
      await this.transport.pauseUnlessStopped(this.copyRefusedPauseMs)
      this.transport.settle(rawMessage, 'returned', channel =>
        channel.nack(rawMessage, false, true)
      )
      return
    }
    await this.copyThenAck(
      rawMessage,
      'returned',
      this.waitingCopies(rawMessage, headers),
      (error, { queue }) =>
        this.logger.error(
          'The retry queue refused a message, so it was put in another queue',
          { messageId, queue, error: serializeError(error) }
        )
    )
  }

  /**
   * The copies to make of a message that can't be dead-lettered yet: one that comes back after a while, or if that's
   * refused too, one at the back of the service queue. Neither is made if the transport stops while the service queue may
   * be missing, so the message then goes to a queue that keeps it for long enough to bring the service queue back.
   */
  private waitingCopies(
    rawMessage: RabbitMqMessage,
    headers: Record<string, unknown>
  ): RabbitMqCopy[] {
    const isFor = () => this.transport.mayLoseOriginals()
    return [
      this.retryCopy(rawMessage, this.deadLetterRetryDelayMs, headers),
      this.lastCopy(headers),
      {
        ...this.retryCopy(rawMessage, LAST_RESORT_DELAY_MS, headers),
        isLastResort: true,
        isFor
      },
      { ...this.lastCopy(headers), isLastResort: true, isFor }
    ]
  }

  /**
   * A copy that waits in a retry queue
   */
  private retryCopy(
    rawMessage: RabbitMqMessage,
    delay: Milliseconds,
    headers: Record<string, unknown>
  ): RabbitMqCopy {
    const queue = this.retryQueueFor(delay)
    return {
      queue,
      headers,
      expiration: String(delay),
      prepare: async () => this.transport.prepareRetryQueue(rawMessage, queue)
    }
  }

  /**
   * The copy to make when no other queue took one. A `nack` would put the message at the head of the service queue, and
   * hold up those behind it.
   */
  private lastCopy(headers: Record<string, unknown>): RabbitMqCopy {
    return {
      queue: this.queues.serviceQueue,
      headers,
      pauseMs: this.copyRefusedPauseMs
    }
  }

  /**
   * Copies a received message to the first queue that accepts it, and acks the original once the broker confirms the
   * copy, so it isn't lost whatever happens in between. If none does, the original goes back to the service queue.
   *
   * It has no time limit, since the original is safe and giving up would only run its handler again. Once the transport
   * stops, only this wait ends after a few seconds: the copy can still be confirmed, and the original acked, until the
   * transport disconnects.
   * @param message the message to copy
   * @param action what happens to the message, for logs
   * @param copies the copy to make, then those to make instead if the broker refuses it
   * @param onRefused called when a later copy was accepted, with why the first was refused and the copy that was made
   * @throws the error of the first copy if every copy is refused
   * @throws RabbitMqTopologyRefused if the transport stops while a retry waits for the topology, without settling the
   * original
   * @throws RabbitMqMessageNotConfirmed if the transport stops first
   */
  private async copyThenAck(
    message: RabbitMqMessage,
    action: string,
    copies: RabbitMqCopy[],
    onRefused: (error: unknown, copy: RabbitMqCopy) => void
  ): Promise<void> {
    const startedAt = Date.now()
    const signal = this.transport.stopSignal()
    const settled = this.copyToFirst(message, action, copies, onRefused)
    let timeout: NodeJS.Timeout | undefined
    let onStop: (() => void) | undefined
    const stopped = new Promise<never>((_resolve, reject) => {
      onStop = () => {
        const remaining = this.transport.stopDeadline(startedAt) - Date.now()
        if (remaining > 0) {
          // The deadline can be later by then
          timeout = setTimeout(onStop!, remaining)
          return
        }
        reject(
          new RabbitMqMessageNotConfirmed(
            messageNameOf(message),
            message.properties.messageId as string | undefined,
            copies[0].queue,
            RabbitMqNotConfirmedReason.Stopped,
            true,
            undefined,
            true
          )
        )
      }
      if (signal.aborted) {
        onStop()
      } else {
        signal.addEventListener('abort', onStop)
      }
    })
    try {
      // Whichever is later is still handled by the race, so it's never an unhandled rejection
      await Promise.race([settled, stopped])
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onStop!)
    }
  }

  private async copyToFirst(
    message: RabbitMqMessage,
    action: string,
    copies: RabbitMqCopy[],
    onRefused: (error: unknown, copy: RabbitMqCopy) => void
  ): Promise<void> {
    const canBeAcked = () => this.transport.canSettle(message)
    // The broker refuses another user's `userId`
    const { userId: _userId, ...properties } = message.properties
    const longProperties = findLongProperties(properties)
    if (longProperties.length) {
      this.logger.warn(
        "Left out properties of a message that are over 255 bytes, which can't be sent again",
        { properties: longProperties, action }
      )
    }
    let refusal: { error: unknown } | undefined

    for (const copy of copies) {
      const { queue, headers, expiration, pauseMs, isFor, prepare } = copy
      if (refusal && isFor && !isFor(refusal.error)) {
        continue
      }
      if (refusal && pauseMs) {
        await this.transport.pauseUnlessStopped(pauseMs)
      }
      try {
        if (canBeAcked()) {
          await prepare?.()
          await this.transport.publishCopy(
            {
              // Only read for an error
              get messageName() {
                return messageNameOf(message)
              },
              isCopy: true,
              isLastResort: copy.isLastResort,
              exchange: DEFAULT_EXCHANGE,
              routingKey: queue,
              content: message.content,
              options: {
                ...properties,
                ...Object.fromEntries(
                  longProperties.map(name => [name, undefined])
                ),
                headers,
                // Replaces the original's, which would remove a dead letter from its queue
                expiration,
                persistent: true,
                mandatory: true
              }
            },
            canBeAcked
          )
        }
      } catch (error) {
        if (canBeAcked()) {
          if (
            error instanceof RabbitMqMessageNotConfirmed &&
            error.reason === RabbitMqNotConfirmedReason.Stopped
          ) {
            // The transport is disconnecting, which returns the original to its queue
            throw error
          }
          if (copy.isRetry && error instanceof RabbitMqTopologyRefused) {
            throw error
          }
          // It may have been deleted since it was checked
          this.transport.forgetQueue(queue)
          refusal ??= { error }
          continue
        }
      }
      // Logs that it's stale if its channel has closed, as the broker then delivers it again
      this.transport.settle(message, action, open => {
        open.ack(message)
        this.logger.debug('Message copied and acked', {
          messageId: message.properties.messageId,
          action,
          queue
        })
        if (refusal) {
          onRefused(refusal.error, copy)
        }
      })
      return
    }

    this.transport.settle(message, action, open =>
      open.nack(message, false, true)
    )
    throw refusal!.error
  }

  /**
   * Logs that waiting dead letters are still refused, once a minute at most
   */
  private logStillRefused(error: unknown): void {
    this.stillRefused.count++
    const now = Date.now()
    if (now - this.stillRefused.loggedAt < STILL_REFUSED_LOG_INTERVAL_MS) {
      return
    }
    this.logger.error(
      `The dead letter queue still refuses messages, so they wait and are tried again. ${CHECK_QUEUES}`,
      {
        deadLetterQueue: this.queues.deadLetterQueue,
        refusedSinceLastLogged: this.stillRefused.count,
        error: serializeError(error)
      }
    )
    this.stillRefused = { count: 0, loggedAt: now }
  }

  /**
   * Sends a message to the dead letter queue again if that refused it before. The recoverability policy has already
   * decided, so its handler doesn't run.
   * @returns whether it was one
   */
  async deadLetterIfPending(message: RabbitMqMessage): Promise<boolean> {
    const failure = pendingFailureOf(message.properties.headers ?? {})
    if (!failure) {
      return false
    }
    try {
      await this.deadLetter(message, failure)
    } catch (error) {
      this.logStillRefused(error)
    }
    return true
  }

  /**
   * The name of the retry queue that a message waits in for a delay
   */
  private retryQueueFor(delay: Milliseconds): string {
    return `${this.queues.retryQueue}-${toRetryQueueDelay(delay)}ms`
  }
}
