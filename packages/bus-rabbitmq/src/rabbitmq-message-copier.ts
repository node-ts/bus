import {
  createMessageFailure,
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  MessageFailure,
  MessageNotSendable,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { Message as RabbitMqMessage } from 'amqplib'
import { isChannelLost } from './broker-error'
import {
  ABANDONED_DELIVERIES_HEADER,
  DEAD_LETTER_PENDING_HEADER,
  DELIVERY_COUNT_HEADERS,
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
import { RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqDeliveries } from './rabbitmq-deliveries'
import { RabbitMqLimits } from './rabbitmq-limits'
import {
  DEFAULT_EXCHANGE,
  getAbandonedDeliveries,
  getFailedAttempts,
  isDeliveryUncounted
} from './rabbitmq-message-format'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqServiceQueue } from './rabbitmq-service-queue'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RabbitMqTopologyKeeper } from './rabbitmq-topology-keeper'
import { toRetryDelay, toRetryQueueDelay } from './retry-delay'
import { StopPeriod } from './stop-period'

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
   * Whether the message is left unsettled, rather than returned to its queue, if this is the last copy and it's refused
   */
  isOptional?: boolean
  /**
   * Declares or checks the queue
   */
  prepare?: () => Promise<void>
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
 * Retries, sets aside and dead-letters received messages, by copying each to another queue and acking it once the broker
 * confirms the copy, so that it's always on at least one queue
 */
export class RabbitMqMessageCopier {
  /**
   * How many waiting dead letters were refused again since that was last logged
   */
  private stillRefused = { count: 0, loggedAt: 0 }

  /**
   * @param definition the names of the queues
   * @param topology declares or checks the queues it copies to
   * @param serviceQueue knows whether messages can go back to the service queue
   * @param publisher sends the copies
   * @param deliveries settles the originals
   * @param connection ends a pause when it's back, since the queue that refused a message may be too
   * @param stopPeriod how long copying a message can take once the transport stops
   * @param limits how long it waits after a queue refuses a message
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly topology: RabbitMqTopologyKeeper,
    private readonly serviceQueue: RabbitMqServiceQueue,
    private readonly publisher: RabbitMqPublisher,
    private readonly deliveries: RabbitMqDeliveries,
    private readonly connection: RabbitMqConnection,
    private readonly stopPeriod: StopPeriod,
    private readonly limits: RabbitMqLimits,
    private readonly logger: Logger
  ) {}

  /**
   * Copies a message to the retry queue for its delay, then acks it
   * @param message the message to retry
   * @param retryDelay how long until it's redelivered, in milliseconds
   * @param attempt how many times handling it has failed, with this one
   * @throws MessageNotSendable if its headers leave no room to count another attempt, without settling it
   */
  async retry(
    message: RabbitMqMessage,
    retryDelay: Milliseconds,
    attempt: number
  ): Promise<void> {
    await this.copyBack(message, retryDelay, {
      [FAILED_ATTEMPTS_HEADER]: attempt
    })
  }

  /**
   * Puts a message back in the service queue unhandled, with the same counts, then acks it. It's dead-lettered if its
   * headers leave no room for them.
   * @param message the message to put back
   * @param delay how long until it's redelivered, in milliseconds. Without one, it goes straight to the back of the queue.
   * @param isOptional whether to leave the message unsettled if no queue takes the copy
   * @returns whether the message was settled
   */
  async setAside(
    message: RabbitMqMessage,
    delay: Milliseconds | undefined,
    isOptional = false
  ): Promise<boolean> {
    const failedAttempts = this.failedAttemptsOf(message)
    try {
      return await this.copyBack(
        message,
        delay,
        {
          [FAILED_ATTEMPTS_HEADER]: failedAttempts,
          [ABANDONED_DELIVERIES_HEADER]: getAbandonedDeliveries(message)
        },
        isOptional
      )
    } catch (error) {
      if (!(error instanceof MessageNotSendable)) {
        throw error
      }
      await this.deadLetterWith(message, error, failedAttempts)
      return true
    }
  }

  /**
   * Counts a delivery that was abandoned, if the queue of the message doesn't, by replacing the message with a copy that
   * has the count
   * @returns whether it did, so that the copy is delivered instead. If the queue refuses the copy, as when it's full, the
   * message is handled as it is.
   */
  async countAbandonedDelivery(message: RabbitMqMessage): Promise<boolean> {
    return (
      isDeliveryUncounted(message) &&
      (await this.setAside(message, undefined, true))
    )
  }

  /**
   * Copies a message so that it comes back to the service queue, then acks it. It's dead-lettered instead if the bus stops
   * while its queue may be missing.
   * @param delay how long until it's redelivered, or undefined to put it at the back of the service queue
   * @param counts the headers that count its deliveries, for the copy
   * @param isOptional whether to leave the message unsettled if no queue takes the copy
   * @returns whether the message was settled
   * @throws MessageNotSendable if its headers leave no room for the counts, without settling it
   */
  private async copyBack(
    message: RabbitMqMessage,
    delay: Milliseconds | undefined,
    counts: Record<string, number>,
    isOptional = false
  ): Promise<boolean> {
    const meta = { ...counts, messageId: message.properties.messageId }
    // A replayed dead letter carries the failure metadata of its last failure, which is stale once it's retried
    const {
      [FAILURE_HEADER]: _staleFailure,
      [DEAD_LETTER_PENDING_HEADER]: _stalePending,
      [ABANDONED_DELIVERIES_HEADER]: _staleCount,
      ...received
    } = message.properties.headers ?? {}
    const headers = fitRetryHeaders({ ...received, ...counts })
    if (!headers) {
      throw new MessageNotSendable(
        messageNameOf(message) ?? 'a message',
        'RabbitMqTransport',
        'its headers leave no room to count another attempt'
      )
    }
    const copies = [
      ...(delay === undefined
        ? []
        : this.retryCopies(message, toRetryDelay(delay), headers)),
      this.lastCopy(headers)
    ]
    const [{ queue: firstQueue }] = copies
    this.logger.debug('Returning message', {
      ...meta,
      delay,
      queue: firstQueue
    })
    try {
      return await this.copyThenAck(
        message,
        'returned',
        copies.map(copy => ({ ...copy, isRetry: true, isOptional })),
        (error, { queue }) =>
          this.logger.error(
            queue === this.definition.queueName
              ? 'The retry queue refused a message, so it was put at the back of the service queue to be retried without its delay. Check that the queue exists'
              : 'The service queue refused a message to retry, so it was put in a retry queue. Check that the service queue exists and is not full',
            {
              ...meta,
              retryQueue: copies.at(-2)?.queue,
              queue,
              error: serializeError(error)
            }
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
      await this.deadLetterWith(message, error, counts[FAILED_ATTEMPTS_HEADER])
      return true
    }
  }

  /**
   * Dead-letters a message for an error that no handler threw
   * @param failedAttempts how many times handling it has failed
   */
  async deadLetterWith(
    message: RabbitMqMessage,
    error: unknown,
    failedAttempts: number
  ): Promise<void> {
    await this.deadLetter(
      message,
      createMessageFailure(error, {
        failedAttempts,
        endpoint: this.definition.queueName,
        messageId: message.properties.messageId as string | undefined
      })
    )
  }

  /**
   * Copies a message to the dead letter queue with its failure metadata, then acks it. The headers that count its
   * deliveries are left off the copy.
   *
   * If the queue refuses it, such as when it's missing or full, the copy waits in a retry queue and `readNextMessage`
   * tries again, without the handler running.
   */
  async deadLetter(
    rawMessage: RabbitMqMessage,
    failure: MessageFailure
  ): Promise<void> {
    const {
      // The attempt count is in the failure metadata, and leaving these off lets a replayed message start again
      [FAILED_ATTEMPTS_HEADER]: _failedAttempts,
      [ABANDONED_DELIVERIES_HEADER]: _abandonedDeliveries,
      [DEAD_LETTER_PENDING_HEADER]: _pending,
      ...received
    } = rawMessage.properties.headers ?? {}
    DELIVERY_COUNT_HEADERS.forEach(name => delete received[name])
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
    const { deadLetterQueueName: deadLetterQueue } = this.definition
    await this.copyThenAck(
      rawMessage,
      'dead-lettered',
      [
        { queue: deadLetterQueue, headers },
        ...(this.topology.declaresAtRuntime
          ? [
              {
                queue: deadLetterQueue,
                headers,
                isFor: (refusal: unknown) =>
                  refusal instanceof EndpointNotFound,
                prepare: async () =>
                  this.serviceQueue
                    .restore()
                    // The service queue's settings mustn't keep messages from being dead-lettered
                    .catch(async () => this.topology.declareDeadLetterQueue())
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
    const headers = fitRetryHeaders(rawMessage.properties.headers ?? {})
    this.logger.error(
      'The headers of a message leave no room to dead-letter it, so it waits in a retry queue, and its handler will run again',
      { messageId, retryDelay: this.limits.deadLetterRetryDelayMs, failure }
    )
    if (!headers) {
      // No copy of it can be sent. Without the pause its handler would run again straight away.
      await this.connection.waitFor(
        this.limits.copyRefusedPauseMs,
        this.stopPeriod.signal
      )
      this.deliveries.settle(rawMessage, 'returned', channel =>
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
    const isFor = () => this.serviceQueue.mayLoseOriginals
    return [
      this.retryCopy(rawMessage, this.limits.deadLetterRetryDelayMs, headers),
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
   * The copies to make of a message to retry. It waits in a retry queue, unless the service queue may not be bound by the
   * time it's due. Then it waits here, and goes straight to the service queue, which needs no binding.
   */
  private retryCopies(
    rawMessage: RabbitMqMessage,
    delay: Milliseconds,
    headers: Record<string, unknown>
  ): RabbitMqCopy[] {
    const waiting = this.retryCopy(rawMessage, delay, headers)
    return this.serviceQueue.mayBeUnbound(delay)
      ? [
          {
            queue: this.definition.queueName,
            headers,
            prepare: async () =>
              this.connection.waitFor(delay, this.stopPeriod.signal)
          },
          waiting
        ]
      : [waiting]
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
      prepare: async () =>
        this.topology.ensureRetryQueue(queue).catch(error => {
          // A closed channel is logged as stale when settling the message
          if (this.needsCopy(rawMessage) && !isChannelLost(error)) {
            throw error
          }
        })
    }
  }

  /**
   * The copy to make when no other queue took one. A `nack` would put the message at the head of the service queue, and
   * hold up those behind it.
   */
  private lastCopy(headers: Record<string, unknown>): RabbitMqCopy {
    return {
      queue: this.definition.queueName,
      headers,
      pauseMs: this.limits.copyRefusedPauseMs
    }
  }

  /**
   * Copies a received message to the first queue that accepts it, and acks the original once the broker confirms the
   * copy, so it isn't lost whatever happens in between. If none does, the original goes back to the service queue.
   *
   * It has no time limit, since the original is safe and giving up would only run its handler again. Once the transport
   * stops, only this wait ends after a few seconds: the copy can still be confirmed, and the original acked, until the
   * transport disconnects. If the original's queue was deleted, nothing else has the message, so the wait goes on until the
   * transport disconnects.
   * @param message the message to copy
   * @param action what happens to the message, for logs
   * @param copies the copy to make, then those to make instead if the broker refuses it
   * @param onRefused called when a later copy was accepted, with why the first was refused and the copy that was made
   * @returns whether the original was settled, which it's not if every copy is refused and the last is optional
   * @throws the error of the first copy if every copy is refused otherwise
   * @throws RabbitMqTopologyRefused if the transport stops while a retry waits for the topology, without settling the
   * original
   * @throws RabbitMqMessageNotConfirmed if the transport stops first
   */
  private async copyThenAck(
    message: RabbitMqMessage,
    action: string,
    copies: RabbitMqCopy[],
    onRefused: (error: unknown, copy: RabbitMqCopy) => void
  ): Promise<boolean> {
    const startedAt = Date.now()
    const { signal } = this.stopPeriod
    const settled = this.copyToFirst(message, action, copies, onRefused)
    let timeout: NodeJS.Timeout | undefined
    let onStop: (() => void) | undefined
    let isWarned = false
    const stopped = new Promise<never>((_resolve, reject) => {
      onStop = () => {
        const remaining =
          this.stopPeriod.deadline(startedAt, !!this.serviceQueue.refusal) -
          Date.now()
        if (remaining > 0) {
          // The deadline can be later by then
          timeout = setTimeout(onStop!, remaining)
          return
        }
        if (!this.serviceQueue.takesBack(message)) {
          if (!isWarned) {
            isWarned = true
            this.logger.warn(
              "The bus is stopping, but RabbitMQ has not confirmed the copy of a message whose queue was deleted, so it waits for that. Nothing else has the message, so it's lost if the process is killed first",
              { messageId: message.properties.messageId, action }
            )
          }
          // The queue can turn out to have only been unavailable, and then still has the message
          timeout = setTimeout(onStop!, this.limits.stopTimeoutMs)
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
      return await Promise.race([settled, stopped])
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', onStop!)
    }
  }

  /**
   * Whether a message has to be copied to be kept: either it can still be acked, or its channel has closed and its queue
   * was deleted, so the broker doesn't deliver it again
   */
  private needsCopy(message: RabbitMqMessage): boolean {
    return (
      this.deliveries.canSettle(message) ||
      !this.serviceQueue.takesBack(message)
    )
  }

  private async copyToFirst(
    message: RabbitMqMessage,
    action: string,
    copies: RabbitMqCopy[],
    onRefused: (error: unknown, copy: RabbitMqCopy) => void
  ): Promise<boolean> {
    const isNeeded = () => this.needsCopy(message)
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
        await this.connection.waitFor(pauseMs, this.stopPeriod.signal)
      }
      try {
        if (isNeeded()) {
          await prepare?.()
          await this.publisher.publishCopy(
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
            isNeeded
          )
        }
      } catch (error) {
        if (isNeeded()) {
          // Disconnecting returns the original to its queue. A retry that can't wait any longer is dead-lettered.
          const isStopped =
            error instanceof RabbitMqMessageNotConfirmed &&
            error.reason === RabbitMqNotConfirmedReason.Stopped
          if (isStopped && !this.serviceQueue.takesBack(message)) {
            this.logger.error(
              'The bus disconnected before RabbitMQ confirmed the copy of a message whose queue was deleted, so the message may be lost',
              {
                messageId: message.properties.messageId,
                action,
                queue,
                error: serializeError(error)
              }
            )
          }
          if (
            isStopped ||
            (copy.isRetry && error instanceof RabbitMqTopologyRefused)
          ) {
            throw error
          }
          // It may have been deleted since it was checked
          this.topology.forget({ kind: 'queue', name: queue })
          refusal ??= { error }
          continue
        }
      }
      const copied = () => {
        this.logger.debug('Message copied', {
          messageId: message.properties.messageId,
          action,
          queue
        })
        if (refusal) {
          onRefused(refusal.error, copy)
        }
      }
      if (
        this.deliveries.canSettle(message) ||
        this.serviceQueue.takesBack(message)
      ) {
        // Logs that it's stale if its channel has closed, as the broker then delivers it again
        this.deliveries.settle(message, action, open => {
          open.ack(message)
          copied()
        })
      } else {
        copied()
      }
      return true
    }

    if (copies.at(-1)!.isOptional) {
      return false
    }
    const isQueueGone = !this.serviceQueue.takesBack(message)
    if (isQueueGone) {
      this.logger.error(
        'No copy could be made of a message whose queue was deleted, so the message may be lost',
        {
          messageId: message.properties.messageId,
          action,
          error: serializeError(refusal!.error)
        }
      )
    }
    if (!isQueueGone || this.deliveries.canSettle(message)) {
      // Logs that the broker delivers it again if its channel has closed
      this.deliveries.settle(message, action, open =>
        open.nack(message, false, true)
      )
    }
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
        deadLetterQueue: this.definition.deadLetterQueueName,
        refusedSinceLastLogged: this.stillRefused.count,
        error: serializeError(error)
      }
    )
    this.stillRefused = { count: 0, loggedAt: now }
  }

  /**
   * Puts back a message that wasn't read, with the same counts, or dead-letters one that waits for that. It never throws.
   * @param isQueueGone whether the queue it came from may be gone, so that RabbitMQ would drop it if it isn't copied. The
   * copy is then a retry without a delay, which waits until the service queue is there.
   */
  async keepUnread(
    message: RabbitMqMessage,
    isQueueGone: boolean
  ): Promise<void> {
    try {
      if (!(await this.deadLetterIfPending(message))) {
        await this.setAside(message, isQueueGone ? 0 : undefined)
      }
    } catch (error) {
      const context = {
        messageId: message.properties.messageId,
        error: serializeError(error)
      }
      if (isQueueGone) {
        this.logger.error(
          'Could not keep a message that was not handled',
          context
        )
      } else {
        this.logger.debug(
          'Could not put back a message that was not handled, so RabbitMQ delivers it again',
          context
        )
      }
    }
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

  private failedAttemptsOf(message: RabbitMqMessage): number {
    return getFailedAttempts(message, this.definition.retryQueueExchange)
  }

  /**
   * The name of the retry queue that a message waits in for a delay
   */
  private retryQueueFor(delay: Milliseconds): string {
    return `${this.definition.retryQueue}-${toRetryQueueDelay(delay)}ms`
  }
}
