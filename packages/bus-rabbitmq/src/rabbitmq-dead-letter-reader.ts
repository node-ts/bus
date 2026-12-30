import {
  FAILURE_HEADER,
  fromFailureHeader,
  MessageNotSendable,
  Milliseconds,
  ResourcesNotProvisioned,
  sleep,
  TransportDeadLetter,
  TransportDeadLetters,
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
  RabbitMqDeadLettersNotReturned,
  RabbitMqManagementUrlMissing,
  RabbitMqMessageNotConfirmed,
  RabbitMqNotAnswering,
  RabbitMqNotConfirmedReason
} from './error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqLimits } from './rabbitmq-limits'
import { RabbitMqManagementClient } from './rabbitmq-management-client'
import { DEFAULT_EXCHANGE, messageNameOf } from './rabbitmq-message-format'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { settleBy } from './settle-by'

/**
 * How many dead letters each consumer is sent at most. It starts with a few, since nobody knows how large they are, and
 * then sends about as much as Node.js can hold.
 */
const FIRST_BLOCK_SIZE = 10
const MAX_BLOCK_SIZE = 1_000
const MAX_BLOCK_BYTES = 32 * 1024 * 1024

/**
 * The header in which a quorum queue counts the deliveries that its limit is about
 */
const DELIVERY_COUNT_HEADER = 'x-delivery-count'

/**
 * The header in which the broker says why it last moved a message to another queue
 */
const LAST_DEATH_REASON_HEADER = 'x-last-death-reason'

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
 * How long the broker may still count the consumer of a channel that was closed
 */
const OWN_CONSUMER_MS = 1_000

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
  /**
   * The consumer that the broker sends more to
   */
  consumerTag?: string
  /**
   * Whether it's known to be a classic queue. That doesn't count a cancelled consumer, not even one that still holds
   * messages, which a quorum queue does.
   */
  isClassic: boolean
  /**
   * What the broker sent and wasn't looked at yet. An ack lets it send one more than the block, which is for the next one.
   */
  received: ConsumeMessage[]
  /**
   * The delivery tags of all that has to be put back, with the consumer that holds each
   */
  held: Map<number, string>
  /**
   * Called when `received` or `isOpen` changes
   */
  onChange: () => void
}

interface QueueState {
  messageCount: number
  consumerCount: number
}

/**
 * A dead letter that was read, and the look that holds it
 */
interface HeldDeadLetter {
  message: ConsumeMessage
  look: Look
}

/**
 * Waits for a broker that may never answer, such as while it blocks the connection
 */
const within = async <T>(
  request: Promise<T>,
  timeoutMs: Milliseconds,
  onTimeout: () => Error = () => new RabbitMqNotAnswering(timeoutMs)
): Promise<T> => {
  let timeout: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      request,
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(onTimeout()), timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timeout)
  }
}

/**
 * Reads, replays and removes dead letters. AMQP can't show a message without taking it, so it takes them all, and puts back
 * those it didn't change in a way that RabbitMQ doesn't count towards the queue's delivery limit from 4.3 on.
 *
 * Someone else who looks meanwhile only sees that it's there by its consumer. So the queue has one, as the broker counts
 * them, from before it takes the first until all are back.
 */
export class RabbitMqDeadLetterReader implements TransportDeadLetters {
  /**
   * @param definition the names of the queues
   * @param connection opens a channel for each look
   * @param getPublisher gets what sends the copies on the current connection
   * @param createManagementClient gets the client that reads the delivery limit, or undefined without a `managementUrl`
   * @param limits how long it waits for the broker
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly getConnection: () => RabbitMqConnection,
    private readonly getPublisher: () => RabbitMqPublisher,
    private readonly createManagementClient: () =>
      RabbitMqManagementClient | undefined,
    private readonly limits: RabbitMqLimits
  ) {}

  async *read({
    onIncomplete = () => undefined
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    const probe = await this.openChannel()
    let look: Look | undefined
    try {
      const { messageCount, consumerCount } = await this.checkQueue(probe)
      const deliveryLimit = await this.readDeliveryLimit(probe)
      if (consumerCount) {
        // Another operator may be looking, and holds what this one can't see
        onIncomplete()
      }
      if (!messageCount) {
        return
      }
      look = await this.openLook()
      const messages = this.receive(look, probe, messageCount, onIncomplete)
      for await (const message of messages) {
        this.assertMayReturn(message, deliveryLimit)
        yield this.toDeadLetter({ message, look })
      }
    } finally {
      if (look) {
        await this.putBack(look, probe, onIncomplete)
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

  private async copy(message: ConsumeMessage, look: Look): Promise<void> {
    const { content, properties } = message
    const messageName = messageNameOf(message)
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
          messageName ?? 'a dead letter',
          'RabbitMqTransport',
          'its headers are too large to be sent again'
        ),
        { isDeadLetterUnchanged: true }
      )
    }
    const { queueName } = this.definition
    let isTimedOut = false
    const copying = this.getPublisher().publishCopy(
      {
        messageName,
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
    try {
      await within(copying, this.limits.replayTimeoutMs, () => {
        isTimedOut = true
        return new RabbitMqMessageNotConfirmed(
          messageName,
          properties.messageId as string | undefined,
          queueName,
          RabbitMqNotConfirmedReason.TimedOut,
          true,
          undefined,
          true
        )
      })
    } catch (error) {
      throw (error as { mayArrive?: boolean }).mayArrive === false
        ? Object.assign(error as Error, { isDeadLetterUnchanged: true })
        : error
    }
  }

  /**
   * Has the broker delete a dead letter. RabbitMQ doesn't confirm an ack, but answers the requests of a channel in order. In
   * a cluster, or if it crashes just after, the ack may still not have reached the queue.
   */
  private async ack(message: ConsumeMessage, look: Look): Promise<void> {
    try {
      look.channel.ack(message)
      // Only counts for the next consumer, which sets its own
      await this.answer(look.channel.prefetch(0))
    } catch (error) {
      throw new RabbitMqDeadLettersInterrupted(
        this.definition.deadLetterQueueName,
        false,
        error
      )
    }
    look.held.delete(message.fields.deliveryTag)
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

  private async answer<T>(request: Promise<T>): Promise<T> {
    return within(request, this.limits.replayTimeoutMs)
  }

  private async openChannel(): Promise<Channel> {
    return this.answer(this.getConnection().openCheckChannel())
  }

  private async checkQueue(probe: Channel): Promise<QueueState> {
    const { deadLetterQueueName } = this.definition
    try {
      return await this.answer(probe.checkQueue(deadLetterQueueName))
    } catch (error) {
      throw isNotFound(error)
        ? new ResourcesNotProvisioned('RabbitMqTransport', [
            `RabbitMQ queue ${deadLetterQueueName}`
          ])
        : error
    }
  }

  private async openLook(): Promise<Look> {
    const channel = await this.openChannel()
    const look: Look = {
      channel,
      isOpen: true,
      isClassic: false,
      received: [],
      held: new Map(),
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
   * Reads as many as were counted, then once what came meanwhile, so that it ends
   */
  private async *receive(
    look: Look,
    probe: Channel,
    count: number,
    onIncomplete: () => void
  ): AsyncGenerator<ConsumeMessage> {
    yield* this.receiveCounted(look, probe, count, onIncomplete)
    const now = await this.checkQueue(probe)
    const own = look.isClassic
      ? 1
      : new Set([...look.held.values(), look.consumerTag]).size
    if (now.consumerCount > own) {
      onIncomplete()
    }
    const left = now.messageCount + look.received.length
    for await (const message of this.receiveCounted(
      look,
      probe,
      left,
      onIncomplete
    )) {
      if (message.fields.redelivered) {
        // Somebody else held it, and may have put back only a part yet
        onIncomplete()
      }
      yield message
    }
  }

  private async *receiveCounted(
    look: Look,
    probe: Channel,
    count: number,
    onIncomplete: () => void
  ): AsyncGenerator<ConsumeMessage> {
    let blockSize = FIRST_BLOCK_SIZE
    let largest = 1
    for (let left = count; left > 0; left -= blockSize) {
      blockSize = Math.min(
        left,
        look.consumerTag ? blockSize * 4 : blockSize,
        MAX_BLOCK_SIZE,
        Math.ceil(MAX_BLOCK_BYTES / largest)
      )
      await this.consume(look, blockSize - look.received.length, probe)
      for (let i = 0; i < blockSize; i++) {
        const message = await this.next(look, probe)
        if (!message) {
          // Somebody else took the rest since they were counted
          onIncomplete()
          return
        }
        largest = Math.max(largest, message.content.length)
        yield message
      }
    }
  }

  /**
   * Has the broker send this many more, to a new consumer that takes over from the last. That one is only cancelled once
   * the queue has the new one, and what it was sent stays held. A consumer is about 100 times faster than `basic.get` on a
   * quorum queue.
   */
  private async consume(
    look: Look,
    count: number,
    probe: Channel
  ): Promise<void> {
    if (count <= 0) {
      return
    }
    const { channel, consumerTag: last } = look
    await this.answer(channel.prefetch(count))
    // Known before the broker accepts it, so that it can be cancelled whatever happens
    const consumerTag = `bus-dead-letters-${randomUUID()}`
    look.consumerTag = consumerTag
    await this.answer(
      channel.consume(
        this.definition.deadLetterQueueName,
        message => {
          if (message) {
            look.held.set(message.fields.deliveryTag, consumerTag)
            look.received.push(message)
          } else {
            look.isOpen = false
            look.error = new Error('RabbitMQ cancelled the consumer')
          }
          look.onChange()
        },
        { consumerTag }
      )
    )
    if (last) {
      await this.answer(channel.cancel(last))
      if ([...look.held.values()].includes(last)) {
        const { consumerCount } = await this.checkQueue(probe)
        look.isClassic ||= consumerCount === 1
      }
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
        const { messageCount } = await this.checkQueue(probe)
        // They're not sent if the queue has a single active consumer, which isn't this one
        if (!look.received.length && (!messageCount || Date.now() > deadline)) {
          return undefined
        }
      }
    }
  }

  /**
   * Puts back what's held, and waits until it's in the queue, or the next look would only see a part
   * @throws RabbitMqDeadLettersNotReturned if the broker doesn't answer
   */
  private async putBack(
    look: Look,
    probe: Channel,
    onIncomplete: () => void
  ): Promise<void> {
    try {
      let expected = look.held.size
      if (look.isOpen) {
        expected += await this.release(look, probe)
      } else {
        abandonChannel(look.channel)
      }
      let returned = -1
      let since = Date.now()
      while (true) {
        const { messageCount, consumerCount } = await this.checkQueue(probe)
        if (messageCount >= expected) {
          return
        }
        if (messageCount > returned) {
          returned = messageCount
          since = Date.now()
        }
        const waitMs = consumerCount
          ? OWN_CONSUMER_MS
          : this.limits.stopTimeoutMs
        if (Date.now() - since > waitMs) {
          // Someone else took some, or the queue dropped them
          onIncomplete()
          return
        }
        await sleep(POLL_MS)
      }
    } catch (error) {
      abandonChannel(look.channel)
      throw new RabbitMqDeadLettersNotReturned(
        this.definition.deadLetterQueueName,
        error
      )
    }
  }

  /**
   * Closes the channel of a look, so that the broker puts back what it holds
   * @returns how many were in the queue just before
   */
  private async release(look: Look, probe: Channel): Promise<number> {
    const { channel } = look
    // Tells the type of the queue, if that isn't known yet
    await this.consume(look, 1, probe)
    const { messageCount } = await this.checkQueue(probe)
    if (!look.isClassic) {
      // With a consumer, the broker would send them again before the channel closes, and closing it then counts as a
      // delivery of each. This queue counts the consumer until all are back.
      await this.answer(channel.cancel(look.consumerTag!))
      const tags = [...look.held.keys()]
      // One request for more takes minutes
      for (let i = 0; i < tags.length; i += MAX_BLOCK_SIZE) {
        const deliveryTag = tags[Math.min(i + MAX_BLOCK_SIZE, tags.length) - 1]
        channel.nack({ fields: { deliveryTag } } as ConsumeMessage, true)
      }
    }
    // A classic queue puts them back and drops the consumer at once
    await this.answer(channel.close())
    return messageCount
  }

  /**
   * Gets how many deliveries a dead letter can have had before it's no longer safe to look at it. At least as many are left
   * before the broker deletes it.
   * @throws RabbitMqManagementUrlMissing if every look counts and the limit can't be read
   * @returns undefined if it isn't known
   * @throws RabbitMqDeadLetterQueueUnsafe if the limit is too low, or if every look counts and it isn't known yet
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
    const limit = await management.getDeliveryLimit(
      deadLetterQueueName,
      version
    )
    if (
      countsEveryLook
        ? limit === undefined || limit < MIN_DELIVERY_LIMIT
        : limit === 0
    ) {
      throw new RabbitMqDeadLetterQueueUnsafe(deadLetterQueueName, limit)
    }
    return limit
  }

  /**
   * Checks that a dead letter can be put back. Before RabbitMQ 4.3, a queue replaces the header once it delivers a message
   * again. From 4.3 it goes on from what the queue before it counted, if the broker moved it. Otherwise it only sets the
   * header after a look that was cut off, so until then it can have what a sender put there. A real one is never higher than
   * the header with all deliveries, which the broker always sets.
   */
  private assertMayReturn(
    { fields, properties }: ConsumeMessage,
    deliveryLimit: number | undefined
  ): void {
    const headers = properties.headers ?? {}
    const count: unknown = headers[DELIVERY_COUNT_HEADER]
    const acquired: unknown = headers['x-acquired-count']
    if (
      !fields.redelivered ||
      typeof count !== 'number' ||
      (typeof acquired === 'number' &&
        count > acquired &&
        typeof headers[LAST_DEATH_REASON_HEADER] !== 'string')
    ) {
      return
    }
    const allowed =
      deliveryLimit === undefined
        ? MAX_DELIVERIES_UNKNOWN_LIMIT
        : Math.floor(deliveryLimit / 2)
    if (count > allowed) {
      throw new RabbitMqDeadLetterQueueUnsafe(
        this.definition.deadLetterQueueName,
        deliveryLimit,
        count,
        properties.messageId as string | undefined
      )
    }
  }

  private toDeadLetter(raw: HeldDeadLetter): TransportDeadLetter {
    const { content, properties } = raw.message
    const headers = properties.headers ?? {}
    // A sender can make any header a table, which can't always be turned into text
    const textOf = (name: string): string | undefined =>
      typeof headers[name] === 'string' ? headers[name] : undefined
    const failureHeader = textOf(FAILURE_HEADER)
    const messageId = properties.messageId as string | undefined
    // Otherwise the last time that RabbitMQ moved it was before the bus dead-lettered it, such as after a retry's delay
    const wasMoved =
      headers[FAILURE_HEADER] === undefined ||
      headers[LAST_DEATH_REASON_HEADER] === 'delivery_limit'
    const movedFrom = wasMoved ? textOf('x-last-death-queue') : undefined
    const failedOn = fromFailureHeader(failureHeader)?.endpoint
    // A sender could have written either
    const isDisputed =
      movedFrom !== undefined &&
      failedOn !== undefined &&
      movedFrom !== failedOn
    return {
      // Its place in the queue changes, and the broker gives it no id
      id: createHash('sha256')
        .update(content)
        .update(`\0${messageId}\0${failureHeader ?? ''}`)
        .digest('hex')
        .slice(0, 16),
      movedFrom: isDisputed ? undefined : movedFrom,
      failureHeader: isDisputed ? undefined : failureHeader,
      messageId,
      body: content.toString(),
      raw
    }
  }
}
