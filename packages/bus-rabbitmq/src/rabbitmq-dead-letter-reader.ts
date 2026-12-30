import {
  FAILURE_HEADER,
  MessageNotSendable,
  ResourcesNotProvisioned,
  sleep,
  TransportDeadLetter,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { Channel, ConsumeMessage } from 'amqplib'
import { createHash, randomUUID } from 'node:crypto'
import { isNotFound } from './broker-error'
import {
  ABANDONED_DELIVERIES_HEADER,
  DEAD_LETTER_PENDING_HEADER,
  deliveryCountHeaderOf,
  FAILED_ATTEMPTS_HEADER,
  findLongProperties,
  fitRetryHeaders
} from './copy-headers'
import {
  RabbitMqDeadLetterQueueUnsafe,
  RabbitMqDeadLettersInterrupted,
  RabbitMqManagementUrlMissing,
  RabbitMqMessageNotConfirmed,
  RabbitMqNotConfirmedReason
} from './error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqLimits } from './rabbitmq-limits'
import { RabbitMqManagementClient } from './rabbitmq-management-client'
import { DEFAULT_EXCHANGE } from './rabbitmq-message-format'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { settleBy } from './settle-by'

/**
 * How many dead letters each consumer is sent at most, so that Node.js never holds them all
 */
const BLOCK_SIZE = 1_000

/**
 * The header in which a quorum queue counts the deliveries that its limit is about
 */
const DELIVERY_COUNT_HEADER = 'x-delivery-count'

/**
 * Before RabbitMQ 4.3, looking counts as a delivery each time. A queue has to allow at least this many.
 */
const MIN_DELIVERY_LIMIT = 1_000

/**
 * From RabbitMQ 4.3, only a look that was cut off counts. Without the management API to read the limit from, a dead letter
 * that has had more than this many is left alone.
 */
const MAX_DELIVERIES_UNKNOWN_LIMIT = 2

const QUIET_MS = 300
const POLL_MS = 50

/**
 * How long the broker may still count the consumer that was cancelled
 */
const OWN_CONSUMER_MS = 1_000

/**
 * How long the management API can take to know a new queue or policy
 */
const LIMIT_KNOWN_WITHIN_MS = 10_000
const LIMIT_POLL_MS = 500

/**
 * The dead letters that one call holds, on a channel of its own
 */
interface Look {
  channel: Channel
  isOpen: boolean
  /**
   * Why it isn't open
   */
  error?: unknown
  consumerTag?: string | undefined
  /**
   * What the broker sent and wasn't looked at yet. An ack lets it send one more than the block, which is for the next one.
   */
  received: ConsumeMessage[]
  /**
   * The delivery tags of all that has to be put back
   */
  held: Set<number>
  /**
   * How many should be in the queue at the end
   */
  expected: number
  /**
   * Called when `received` or `isOpen` changes
   */
  onChange: () => void
}

/**
 * A dead letter that was read, and the look that holds it
 */
interface HeldDeadLetter {
  message: ConsumeMessage
  look: Look
}

/**
 * Reads, replays and removes dead letters. AMQP can't show a message without taking it, so it takes them all, and puts back
 * those it didn't change in a way that RabbitMQ doesn't count towards the queue's delivery limit from 4.3 on.
 */
export class RabbitMqDeadLetterReader {
  /**
   * @param definition the names of the queues
   * @param connection opens a channel for each look
   * @param publisher sends the copies
   * @param createManagementClient gets the client that reads the delivery limit, or undefined without a `managementUrl`
   * @param limits how long it waits for the broker
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly connection: RabbitMqConnection,
    private readonly publisher: RabbitMqPublisher,
    private readonly createManagementClient: () =>
      RabbitMqManagementClient | undefined,
    private readonly limits: RabbitMqLimits
  ) {}

  async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    const probe = await this.connection.openCheckChannel()
    let look: Look | undefined
    try {
      const { messageCount, consumerCount } = await this.checkQueue(probe)
      const deliveryLimit = await this.readDeliveryLimit(probe)
      if (consumerCount) {
        // Another operator may be looking, and holds what this one can't see
        onIncomplete?.()
      }
      if (!messageCount) {
        return
      }
      look = await this.openLook(messageCount)
      for (let left = messageCount; left > 0; left -= BLOCK_SIZE) {
        const size = Math.min(left, BLOCK_SIZE)
        await this.consume(look, size - look.received.length)
        for (let i = 0; i < size; i++) {
          const message = await this.next(look, probe)
          if (!message) {
            // Somebody else took the rest since they were counted
            onIncomplete?.()
            return
          }
          this.assertMayReturn(message, deliveryLimit)
          yield this.toDeadLetter({ message, look })
        }
        await this.cancel(look)
      }
    } finally {
      if (look) {
        await this.putBack(look, probe)
      }
      abandonChannel(probe)
    }
  }

  /**
   * Copies a dead letter to the service queue, then acks it
   */
  async replay({ raw }: TransportDeadLetter): Promise<boolean> {
    const { message, look } = raw as HeldDeadLetter
    this.assertOpen(look, true)
    await this.copy(message, look)
    // Without its channel the copy may not have been sent at all, which the publisher doesn't tell
    this.assertOpen(look, false)
    await this.ack(message, look)
    return true
  }

  async remove({ raw }: TransportDeadLetter): Promise<boolean> {
    const { message, look } = raw as HeldDeadLetter
    this.assertOpen(look, true)
    await this.ack(message, look)
    return true
  }

  private async copy(
    { content, properties }: ConsumeMessage,
    look: Look
  ): Promise<void> {
    const {
      [FAILURE_HEADER]: _failure,
      [FAILED_ATTEMPTS_HEADER]: _failedAttempts,
      [ABANDONED_DELIVERIES_HEADER]: _abandonedDeliveries,
      [DEAD_LETTER_PENDING_HEADER]: _pending,
      ...received
    } = properties.headers ?? {}
    const headers = fitRetryHeaders(received)
    if (!headers) {
      throw Object.assign(
        new MessageNotSendable(
          'a dead letter',
          'RabbitMqTransport',
          'its headers are too large to be sent again'
        ),
        { isDeadLetterUnchanged: true }
      )
    }
    const { queueName } = this.definition
    let isTimedOut = false
    const copying = this.publisher.publishCopy(
      {
        isCopy: true,
        exchange: DEFAULT_EXCHANGE,
        routingKey: queueName,
        content,
        options: {
          ...properties,
          ...Object.fromEntries(
            findLongProperties(properties).map(name => [name, undefined])
          ),
          headers,
          // The broker refuses another user's
          userId: undefined,
          expiration: undefined,
          persistent: true,
          mandatory: true
        }
      },
      // The broker has put the dead letter back once its channel closed, so another copy would repeat it
      () => look.isOpen && !isTimedOut
    )
    let timeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        copying,
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => {
            isTimedOut = true
            reject(
              new RabbitMqMessageNotConfirmed(
                undefined,
                properties.messageId as string | undefined,
                queueName,
                RabbitMqNotConfirmedReason.TimedOut,
                true,
                undefined,
                true
              )
            )
          }, this.limits.replayTimeoutMs)
        })
      ])
    } catch (error) {
      throw (error as { mayArrive?: boolean }).mayArrive === false
        ? Object.assign(error as Error, { isDeadLetterUnchanged: true })
        : error
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Has the broker delete a dead letter. RabbitMQ doesn't confirm an ack, but answers the requests of a channel in order.
   */
  private async ack(message: ConsumeMessage, look: Look): Promise<void> {
    try {
      look.channel.ack(message)
      // Only counts for the next consumer, which sets its own
      await look.channel.prefetch(0)
    } catch (error) {
      throw new RabbitMqDeadLettersInterrupted(
        this.definition.deadLetterQueueName,
        false,
        error
      )
    }
    look.held.delete(message.fields.deliveryTag)
    look.expected--
  }

  private assertOpen(look: Look, isDeadLetterUnchanged: boolean): void {
    if (!look.isOpen) {
      throw new RabbitMqDeadLettersInterrupted(
        this.definition.deadLetterQueueName,
        isDeadLetterUnchanged,
        look.error
      )
    }
  }

  private async checkQueue(
    probe: Channel
  ): Promise<{ messageCount: number; consumerCount: number }> {
    const { deadLetterQueueName } = this.definition
    try {
      return await probe.checkQueue(deadLetterQueueName)
    } catch (error) {
      throw isNotFound(error)
        ? new ResourcesNotProvisioned('RabbitMqTransport', [
            `RabbitMQ queue ${deadLetterQueueName}`
          ])
        : error
    }
  }

  private async openLook(expected: number): Promise<Look> {
    const channel = await this.connection.openCheckChannel()
    const look: Look = {
      channel,
      isOpen: true,
      received: [],
      held: new Set(),
      expected,
      onChange: () => undefined
    }
    channel.on('error', error => (look.error = error))
    channel.on('close', () => {
      look.isOpen = false
      look.onChange()
    })
    return look
  }

  /**
   * Has the broker send this many more. A consumer is about 100 times faster than `basic.get` on a quorum queue.
   */
  private async consume(look: Look, count: number): Promise<void> {
    if (count <= 0) {
      return
    }
    const { channel } = look
    await channel.prefetch(count)
    // Known before the broker accepts it, so that it can be cancelled whatever happens
    look.consumerTag = `bus-dead-letters-${randomUUID()}`
    await channel.consume(
      this.definition.deadLetterQueueName,
      message => {
        if (message) {
          look.held.add(message.fields.deliveryTag)
          look.received.push(message)
        } else {
          look.isOpen = false
          look.error = new Error('RabbitMQ cancelled the consumer')
        }
        look.onChange()
      },
      { consumerTag: look.consumerTag }
    )
  }

  private async cancel(look: Look): Promise<void> {
    const { consumerTag } = look
    if (consumerTag) {
      look.consumerTag = undefined
      await look.channel.cancel(consumerTag)
    }
  }

  /**
   * Waits for the next dead letter of the block
   * @returns undefined if the queue has no more
   */
  private async next(
    look: Look,
    probe: Channel
  ): Promise<ConsumeMessage | undefined> {
    const deadline = Date.now() + this.limits.stopTimeoutMs
    while (true) {
      this.assertOpen(look, true)
      const message = look.received.shift()
      if (message) {
        return message
      }
      const change = Promise.withResolvers<void>()
      look.onChange = change.resolve
      await settleBy(change.promise, Date.now() + QUIET_MS)
      if (look.isOpen && !look.received.length) {
        const { messageCount } = await probe.checkQueue(
          this.definition.deadLetterQueueName
        )
        // They're not sent if the queue has a single active consumer, which isn't this one
        if (!look.received.length && (!messageCount || Date.now() > deadline)) {
          return undefined
        }
      }
    }
  }

  /**
   * Puts back what's held, and waits until it's in the queue, or the next look would only see a part. It never throws, since
   * the broker puts back the same once the channel is closed.
   */
  private async putBack(look: Look, probe: Channel): Promise<void> {
    const limit = this.limits.stopTimeoutMs
    const deadline = Date.now() + limit
    const { channel } = look
    const returning = async () => {
      if (look.isOpen) {
        // With a consumer, the broker would send them again before the channel closes, and closing it then counts as a
        // delivery of each
        await this.cancel(look)
        const tags = [...look.held]
        // One request for more takes minutes on a classic queue
        for (let i = 0; i < tags.length; i += BLOCK_SIZE) {
          const deliveryTag = tags[Math.min(i + BLOCK_SIZE, tags.length) - 1]
          channel.nack({ fields: { deliveryTag } } as ConsumeMessage, true)
        }
        await channel.close()
      }
      while (Date.now() < deadline) {
        const { messageCount, consumerCount } = await probe.checkQueue(
          this.definition.deadLetterQueueName
        )
        if (
          messageCount >= look.expected ||
          // Someone else is looking, and has some of them
          (consumerCount && Date.now() > deadline - limit + OWN_CONSUMER_MS)
        ) {
          break
        }
        await sleep(POLL_MS)
      }
    }
    await settleBy(
      returning().catch(() => abandonChannel(channel)),
      deadline
    )
  }

  /**
   * Gets how many deliveries a dead letter can have had before it's no longer safe to look at it. At least as many are left
   * before the broker deletes it.
   * @throws RabbitMqManagementUrlMissing if every look counts and the limit can't be read
   * @throws RabbitMqDeadLetterQueueUnsafe if the limit is too low, or isn't known
   */
  private async readDeliveryLimit(probe: Channel): Promise<number | undefined> {
    const { version } = probe.connection.serverProperties
    // The same version started to count both ways
    const countsEveryLook =
      deliveryCountHeaderOf(version) === DELIVERY_COUNT_HEADER
    const { deadLetterQueueName } = this.definition
    const management = this.createManagementClient()
    if (!management) {
      if (countsEveryLook) {
        throw new RabbitMqManagementUrlMissing(
          deadLetterQueueName,
          'dead-letters'
        )
      }
      return undefined
    }
    const deadline = Date.now() + LIMIT_KNOWN_WITHIN_MS
    let limit: number | undefined
    while (
      (limit = await management.getDeliveryLimit(
        deadLetterQueueName,
        version
      )) === undefined &&
      Date.now() < deadline
    ) {
      await sleep(LIMIT_POLL_MS)
    }
    if (
      limit === undefined ||
      limit < (countsEveryLook ? MIN_DELIVERY_LIMIT : 1)
    ) {
      throw new RabbitMqDeadLetterQueueUnsafe(deadLetterQueueName, limit)
    }
    return limit
  }

  /**
   * Checks that a dead letter can be put back. What a queue before this one counted may still be in the header, until this
   * one counts too. Then it's too high, which is safe.
   */
  private assertMayReturn(
    { fields, properties }: ConsumeMessage,
    deliveryLimit: number | undefined
  ): void {
    const count: unknown = properties.headers?.[DELIVERY_COUNT_HEADER]
    const allowed =
      deliveryLimit === undefined
        ? MAX_DELIVERIES_UNKNOWN_LIMIT
        : Math.floor(deliveryLimit / 2)
    if (fields.redelivered && typeof count === 'number' && count > allowed) {
      throw new RabbitMqDeadLetterQueueUnsafe(
        this.definition.deadLetterQueueName,
        deliveryLimit,
        count
      )
    }
  }

  private toDeadLetter(raw: HeldDeadLetter): TransportDeadLetter {
    const { content, properties } = raw.message
    const headers = properties.headers ?? {}
    const failureHeader: unknown = headers[FAILURE_HEADER]
    const messageId = properties.messageId as string | undefined
    const queue: unknown = headers['x-last-death-queue']
    // Otherwise the last time that RabbitMQ moved it was before the bus dead-lettered it, such as after a retry's delay
    const wasMoved =
      failureHeader === undefined ||
      headers['x-last-death-reason'] === 'delivery_limit'
    return {
      // Its place in the queue changes, and the broker gives it no id
      id: createHash('sha256')
        .update(content)
        .update(`\0${messageId}\0${String(failureHeader ?? '')}`)
        .digest('hex')
        .slice(0, 16),
      // Another client can send a header with this name
      movedFrom:
        wasMoved && typeof queue === 'string'
          ? { endpoint: queue, isCertain: false }
          : undefined,
      failureHeader,
      messageId,
      body: content.toString(),
      raw
    }
  }
}
