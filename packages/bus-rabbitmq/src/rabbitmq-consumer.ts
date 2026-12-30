import {
  ConnectionHealth,
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError
} from '@node-ts/bus-core'
import { Channel, ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import {
  codeOf,
  ignoreIllegalOperation,
  isChannelLost,
  isNotFound
} from './broker-error'
import { deliveryCountHeaderOf } from './copy-headers'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqDeliveries } from './rabbitmq-deliveries'
import {
  CheckedConsumer,
  RabbitMqDeliveryCheck
} from './rabbitmq-delivery-check'
import { RabbitMqMessageCopier } from './rabbitmq-message-copier'
import {
  dropSentDeliveryCounts,
  getAbandonedDeliveries,
  isDeliveryUncounted
} from './rabbitmq-message-format'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqServiceQueue } from './rabbitmq-service-queue'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RepeatedErrorLog } from './repeated-error-log'
import { settleBy } from './settle-by'

enum UnreadEvent {
  Pushed = 'pushed',
  Stopped = 'stopped'
}

/**
 * Emitted once a lost channel is open again
 */
const CHANNEL_OPENED = 'opened'

/**
 * A consumer of the service queue
 */
interface QueueConsumer {
  channel: Channel
  tag: string
}

/**
 * Receives from the service queue with one consumer, and buffers what it delivers until it's read.
 *
 * A lost channel and a lost consumer are recovered separately. `reopenChannel` gets a channel open again, so that whoever
 * needs one isn't held up by a missing queue. `recover` then consumes again, on another new channel, because the broker
 * closes the channel of a consumer it refuses. That one replaces the open channel once the broker accepts the consumer.
 * Closing the channel gives its messages back to the broker, so a replaced one stays open until they're settled (see
 * `RabbitMqDeliveries`).
 */
export class RabbitMqConsumer implements CheckedConsumer {
  /**
   * Settles the messages it received
   */
  readonly deliveries: RabbitMqDeliveries
  /**
   * The open channel, or undefined while it's being reopened after being lost
   */
  private channel: Channel | undefined
  private isReopening = false
  private readonly channelEvents = new EventEmitter()
  /**
   * The consumer of the service queue, or undefined when stopped or after the broker cancelled it
   */
  private current: QueueConsumer | undefined
  /**
   * The second consumer there is while one replaces another (`replace`): the new one until the broker accepts it, and
   * then the old one until it's cancelled. Messages from either are handled.
   */
  private other: QueueConsumer | undefined
  /**
   * The recovery of the consumer that's in progress, if any. Another one replaces it, and stopping ends it.
   */
  private recovery: symbol | undefined
  private isStarted = false
  /**
   * Since when it should have been consuming but wasn't, and why, until the broker accepts a consumer
   */
  private interrupted:
    | { since: Date; isQueueMissing?: boolean; code?: string | undefined }
    | undefined
  private lastAcceptedAt: Date | undefined
  /**
   * The messages that were received but not read
   */
  private unread: ConsumeMessage[] = []
  private readonly unreadEvents = new EventEmitter()
  /**
   * The copies being made of messages that weren't read, as returning them would lose or count them
   */
  private unreadCopies: Promise<void>[] = []
  private concurrency = 1
  private readonly notReceivingLog: RepeatedErrorLog
  private readonly deliveryCheck: RabbitMqDeliveryCheck

  /**
   * @param definition the name and type of the service queue
   * @param connection the connection to consume on
   * @param serviceQueue knows whether the queue may be missing, and gets it back
   * @param publisher holds the copies of messages that wait for the queue
   * @param deliveryCheckMs how often to see whether the consumer is idle, before checking it
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly connection: RabbitMqConnection,
    private readonly serviceQueue: RabbitMqServiceQueue,
    private readonly publisher: RabbitMqPublisher,
    deliveryCheckMs: Milliseconds,
    private readonly logger: Logger
  ) {
    this.deliveries = new RabbitMqDeliveries(() => this.channel, logger)
    this.notReceivingLog = new RepeatedErrorLog(logger)
    this.deliveryCheck = new RabbitMqDeliveryCheck(this, deliveryCheckMs)
  }

  /**
   * Whether it was started and not stopped since, even if it isn't consuming at the moment
   */
  get isRunning(): boolean {
    return this.isStarted
  }

  /**
   * When the broker last accepted a consumer of the queue
   */
  get acceptedAt(): Date | undefined {
    return this.lastAcceptedAt
  }

  /**
   * What's wrong if it was started but isn't consuming, or `undefined` if nothing is
   */
  get problem(): ConnectionHealth | undefined {
    if (!this.isStarted || !this.interrupted) {
      return undefined
    }
    const { since, isQueueMissing, code } = this.interrupted
    const reason = isQueueMissing
      ? 'The queue does not exist'
      : 'Not consuming from the queue'
    return this.connection.recovery.enabled || !this.lastAcceptedAt
      ? { status: 'down', since, reason, code }
      : {
          // Nothing consumes again
          status: 'failed',
          since,
          reason: `${reason}, and recovery is disabled`,
          code
        }
  }

  /**
   * Whether it's consuming, and every message it received is settled
   */
  get isIdle(): boolean {
    return (
      !!this.current &&
      // Otherwise the broker hasn't accepted it yet
      this.current.channel === this.channel &&
      !this.deliveries.hasUnsettled(this.channel)
    )
  }

  /**
   * Replaces the consumer in case the broker lost it, as RabbitMQ 3.13 does when a quorum queue is deleted and declared again
   * within about 50 ms. The consumer isn't cancelled then, and is still listed, but gets no message of the new queue.
   *
   * The broker counts as many of the new queue's messages as `concurrency` as delivered to it. So messages that wait show
   * that it was lost, but on a quiet service nothing does, and on 3.13 it's replaced whether it was lost or not. From
   * version 4 that's far rarer, so it's only replaced if messages wait.
   */
  async checkDelivery(): Promise<void> {
    const consumer = this.current
    if (!consumer) {
      return
    }
    try {
      const waiting = await this.countWaiting()
      const { version } = consumer.channel.connection.serverProperties
      const canBeLost =
        this.definition.queueType === 'quorum' && version.startsWith('3.')
      if (waiting || canBeLost) {
        await this.replace(consumer, waiting)
      }
    } catch (error) {
      if (isNotFound(error) && this.current === consumer) {
        // It was lost, and then the queue was deleted again
        this.consumerEnded(consumer)
        return
      }
      this.logger.debug('Could not check that RabbitMQ delivers messages', {
        error: serializeError(error)
      })
    }
  }

  /**
   * Opens the channel, without consuming
   * @param concurrency how many messages the broker delivers before some are settled
   */
  async open(concurrency: number): Promise<void> {
    this.concurrency = concurrency
    const channel = await this.openChannel()
    if (channel) {
      this.channel = channel
    } else {
      void this.reopenChannel()
    }
  }

  /**
   * Starts consuming, or if the queue is missing, goes on trying in the background until it exists
   * @throws ResourcesNotProvisioned if the queue is missing and connection recovery is disabled
   */
  async start(): Promise<void> {
    this.isStarted = true
    this.interrupted = { since: new Date() }
    this.lastAcceptedAt = undefined
    if (this.connection.recovery.enabled) {
      this.deliveryCheck.start()
    }
    this.serviceQueue.consuming(!!this.current)
    const channel = await this.getChannel()
    try {
      if (await this.serviceQueue.check()) {
        if (this.connection.recovery.enabled) {
          // It retries in the background and logs its own errors
          void this.recover()
          return
        }
        await this.serviceQueue.restore()
      }
      await this.consume(channel)
    } catch (error) {
      // A lost channel resumes consuming once it's reopened
      if (this.deliveries.isOpen(channel)) {
        this.isStarted = false
        this.deliveryCheck.stop()
        throw error
      }
    }
  }

  /**
   * Cancels the consumer, releases the reads still waiting, and returns the messages that were received but not read
   * @param timeoutMs how long to wait for the broker to confirm the cancel
   * @param copier copies the messages that weren't read and that the queue doesn't take back
   */
  async stop(
    timeoutMs: Milliseconds,
    copier: RabbitMqMessageCopier
  ): Promise<void> {
    this.isStarted = false
    this.deliveryCheck.stop()
    const consumers = [this.current, this.other]
    this.serviceQueue.consuming(!!this.current)
    // Cleared before waiting, so a start() in the meantime makes a consumer of its own
    this.current = undefined
    this.setRecovery(undefined)
    // Each read that's still waiting returns undefined
    this.unreadEvents.emit(UnreadEvent.Stopped)
    const stopped = this.cancel(consumers, copier)
    // Not once the cancel is confirmed, since a slow broker may not do that before the transport disconnects. The cancel is
    // still sent first, so that this consumer doesn't get the copies.
    this.copyUnreadOfDeletedQueue(copier)
    let timeout: NodeJS.Timeout | undefined
    const timedOut = new Promise<void>(resolve => {
      timeout = setTimeout(() => {
        this.logger.warn(
          'RabbitMQ did not confirm in time that it cancelled the consumer, so the transport stopped without waiting. The broker may be low on memory or disk',
          { queueName: this.definition.queueName }
        )
        resolve()
      }, timeoutMs)
    })
    try {
      await Promise.race([stopped, timedOut])
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Waits until the messages that weren't read are copied elsewhere, if stopping had to do that
   * @param signal aborted when to stop waiting
   */
  async unreadKept(signal: AbortSignal): Promise<void> {
    const kept = Promise.all(this.unreadCopies)
    this.unreadCopies = []
    if (signal.aborted) {
      return
    }
    const { promise: aborted, resolve } = Promise.withResolvers<void>()
    const onAbort = () => resolve()
    signal.addEventListener('abort', onAbort)
    try {
      await Promise.race([kept, aborted])
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * Closes its channels, which sends the acks that are still buffered
   * @param deadline when to stop waiting, as a timestamp in milliseconds
   * @param signal aborted once the bus doesn't wait for this any more
   */
  async close(deadline: number, signal: AbortSignal): Promise<void> {
    const channels = [
      this.channel,
      ...this.deliveries.unsettledChannels
    ].filter(channel => channel && this.deliveries.isOpen(channel))
    await settleBy(
      Promise.all(
        channels.map(async channel =>
          channel!.close().catch(ignoreIllegalOperation)
        )
      ),
      deadline,
      signal
    )
  }

  /**
   * Waits for the next consumed message
   * @returns undefined if the transport stops first
   */
  async receiveMessage(): Promise<ConsumeMessage | undefined> {
    return new Promise<ConsumeMessage | undefined>(resolve => {
      const message = this.unread.shift()
      if (message) {
        resolve(message)
        return
      }

      // No messages immediately available, so wait for one to be received
      const messageConsumedCallback = () => {
        const maybeMessage = this.unread.shift()
        if (maybeMessage) {
          unsubscribe()
          resolve(maybeMessage)
        }
      }

      const messageStoppedCallback = () => {
        unsubscribe()
        resolve(undefined)
      }

      const unsubscribe = () => {
        this.unreadEvents.off(UnreadEvent.Pushed, messageConsumedCallback)
        this.unreadEvents.off(UnreadEvent.Stopped, messageStoppedCallback)
      }

      this.unreadEvents.on(UnreadEvent.Pushed, messageConsumedCallback)
      this.unreadEvents.on(UnreadEvent.Stopped, messageStoppedCallback)
    })
  }

  /**
   * Gets the open channel, waiting for it to be reopened if it was lost
   * @throws RabbitMqConnectionRecoveryFailed if the channel can't be reopened
   */
  async getChannel(): Promise<Channel> {
    if (this.channel) {
      return this.channel
    }
    if (this.connection.failure) {
      throw this.connection.failure
    }

    return new Promise<Channel>((resolve, reject) => {
      const onOpened = (channel: Channel) => {
        unsubscribe()
        resolve(channel)
      }
      const stopWaiting = this.connection.onGaveUp(() => {
        unsubscribe()
        reject(this.connection.failure)
      })
      const unsubscribe = () => {
        this.channelEvents.off(CHANNEL_OPENED, onOpened)
        stopWaiting()
      }
      this.channelEvents.on(CHANNEL_OPENED, onOpened)
    })
  }

  /**
   * How many messages wait in the service queue, other than those that were delivered
   * @throws the broker's error if the queue can't be used
   */
  private async countWaiting(): Promise<number> {
    const channel = await this.connection.openCheckChannel()
    try {
      return (await channel.checkQueue(this.definition.queueName)).messageCount
    } finally {
      abandonChannel(channel)
    }
  }

  /**
   * Replaces a consumer with one on a new channel. The old one stays until the broker accepts the new one, so if that's
   * refused, nothing changes. Closing the old one's channel gives back what the broker holds for it. It's cancelled first,
   * or that would also return a message that's on its way.
   * @throws the broker's error if it refuses the new consumer
   */
  private async replace(old: QueueConsumer, waiting: number): Promise<void> {
    const channel = await this.openChannel()
    if (!channel) {
      return
    }
    if (this.current !== old || !this.deliveryCheck.isQuiet) {
      // Stopped, cancelled or lost meanwhile, or it has just got a message, so it works and more may be on their way
      abandonChannel(channel)
      return
    }
    const consumer: QueueConsumer = { channel, tag: randomUUID() }
    this.other = consumer
    try {
      await this.consumeWith(consumer)
      if (this.current === old && this.other === consumer) {
        this.current = consumer
        this.channel = channel
        this.other = old
        this.logger[waiting ? 'info' : 'debug'](
          'RabbitMQ consumer replaced, in case it was lost',
          { queueName: this.definition.queueName, waiting }
        )
      }
      const unused = this.current === consumer ? old : consumer
      await unused.channel.cancel(unused.tag)
      this.deliveries.retire(unused.channel)
    } finally {
      this.other = undefined
    }
  }

  /**
   * Cancels the consumers there are, then returns the messages that weren't read
   */
  private async cancel(
    consumers: (QueueConsumer | undefined)[],
    copier: RabbitMqMessageCopier
  ): Promise<void> {
    await Promise.all(
      consumers.map(async consumer => {
        try {
          await consumer?.channel.cancel(consumer.tag)
        } catch (error) {
          // The channel was lost, which ends its consumer too
          this.logger.debug('Could not cancel the RabbitMQ consumer', {
            error: serializeError(error)
          })
        }
      })
    )
    // The broker can deliver messages until it confirms the cancel, so they're only returned now
    this.returnUnreadMessages(copier)
  }

  /**
   * Copies the messages that weren't read and whose queue may be gone. The broker cancelled their consumer, so no more of
   * them arrive.
   */
  private copyUnreadOfDeletedQueue(copier: RabbitMqMessageCopier): void {
    const isQueueGone = (message: ConsumeMessage) =>
      !this.serviceQueue.takesBack(message)
    const messages = this.unread.filter(isQueueGone)
    this.unread = this.unread.filter(message => !isQueueGone(message))
    this.unreadCopies.push(
      ...messages.map(async message => copier.keepUnread(message, true))
    )
  }

  /**
   * Returns the messages that were received but not read to the queue, other than those of the current consumer, which
   * there is if the transport started again before a slow broker confirmed the cancel. Those from a queue that may be gone
   * are copied elsewhere instead, since RabbitMQ would drop them without an error.
   *
   * RabbitMQ counts a message that's returned as delivered, though nothing handled it. So one that was counted before is
   * copied too, or a service that's restarted often enough would have healthy messages dead-lettered.
   */
  private returnUnreadMessages(copier: RabbitMqMessageCopier): void {
    const isCurrent = (message: ConsumeMessage) =>
      message.fields.consumerTag === this.current?.tag
    const unreadMessages = this.unread.filter(message => !isCurrent(message))
    this.unread = this.unread.filter(isCurrent)
    for (const message of unreadMessages) {
      const isQueueGone = !this.serviceQueue.takesBack(message)
      const isCounted =
        getAbandonedDeliveries(message) > 0 && !isDeliveryUncounted(message)
      if (isQueueGone || isCounted) {
        this.unreadCopies.push(copier.keepUnread(message, isQueueGone))
      } else {
        this.deliveries.returnUnread(message)
      }
    }
  }

  /**
   * Opens the channel to consume on. It doesn't consume, or declare the topology, since the broker closes the channel if
   * it refuses either, such as while the service queue is missing (see `recover`).
   * @returns the channel, or undefined if it closed while it was being set up
   */
  private async openChannel(): Promise<Channel | undefined> {
    const channel = await this.connection.createChannel()
    // A channel without an error listener crashes the process when the broker closes it
    channel.on('error', error => {
      // On any other, the request that was refused rejects with it
      if (channel === this.channel || this.deliveries.isRetired(channel)) {
        this.logger.warn('RabbitMQ channel error', {
          error: serializeError(error)
        })
      }
    })
    channel.on('close', () => this.channelClosed(channel))

    try {
      await channel.prefetch(this.concurrency)
    } catch (error) {
      if (this.deliveries.isOpen(channel)) {
        await channel.close().catch(() => undefined)
      }
      throw error
    }

    return this.deliveries.isOpen(channel) ? channel : undefined
  }

  /**
   * Called when any channel that `openChannel` opened closes, whatever the reason
   */
  private channelClosed(channel: Channel): void {
    this.deliveries.channelClosed(channel)
    if (this.current?.channel === channel) {
      this.current = undefined
      this.interrupted ??= { since: new Date() }
      this.serviceQueue.consuming(false)
    }
    if (this.other?.channel === channel) {
      this.other = undefined
    }
    if (this.connection.isClosing) {
      return
    }
    // Messages received on the closed channel can't be acked. The broker redelivers them, unless their queue was deleted.
    this.unread = this.unread.filter(
      message =>
        !this.deliveries.wasReceivedOn(message, channel) ||
        !this.serviceQueue.takesBack(message)
    )
    // So a copy that's held for one of them is given up
    this.publisher.recheckHeld()
    if (channel !== this.channel) {
      return
    }

    this.channel = undefined

    if (!this.connection.recovery.enabled) {
      this.connection.giveUp(undefined)
      return
    }

    this.logger.warn('RabbitMQ channel closed, reopening')
    void this.reopenChannel()
  }

  /**
   * Opens a channel again, backing off up to `maxRetries` times, then has the consumer recovered on it
   */
  private async reopenChannel(): Promise<void> {
    if (this.isReopening) {
      return
    }
    this.isReopening = true

    try {
      for (
        let attempt = 1;
        !this.channel && this.connection.isRecoverable;
        attempt++
      ) {
        try {
          const channel = await this.openChannel()
          if (channel && (this.connection.isClosing || this.channel)) {
            // The recovery of the consumer may have replaced the lost channel meanwhile
            await channel.close().catch(() => undefined)
            return
          }
          if (channel) {
            this.channel = channel
            this.logger.info('RabbitMQ channel reopened')
            this.channelEvents.emit(CHANNEL_OPENED, channel)
            if (this.isStarted && !this.recovery) {
              // One in progress carries on instead, so a consumer that closes its channel each time still backs off
              void this.recover()
            }
            return
          }
        } catch (error) {
          if (!this.channel && attempt > this.connection.recovery.maxRetries) {
            this.connection.giveUp(error)
            return
          }
          this.logger.debug('Failed to reopen RabbitMQ channel', {
            attempt,
            error: serializeError(error)
          })
        }

        await this.connection.waitBeforeRecovering(attempt)
      }
    } finally {
      this.isReopening = false
    }
  }

  /**
   * Called when the broker cancels a consumer, such as when the service queue is deleted or moves to another node.
   * The channel stays open, so messages already received are still handled and settled on it. Closing it would skip
   * the retry or dead letter copy of a message being handled, which a deleted queue can't redeliver.
   */
  private consumerEnded(consumer: QueueConsumer): void {
    const { queueName } = this.definition
    const wasCurrent = this.current === consumer
    if (wasCurrent) {
      this.current = undefined
      this.interrupted ??= { since: new Date() }
    }
    if (this.other === consumer) {
      this.other = undefined
    }
    this.serviceQueue.consumerCancelled(consumer.tag, !!this.current)
    if (!wasCurrent) {
      // stop() had cancelled it already, or there's another
      return
    }
    if (!this.connection.recovery.enabled) {
      this.logger.error(
        'RabbitMQ cancelled the consumer, and connection recovery is disabled. No more messages will be received until the bus is restarted',
        { queueName }
      )
      return
    }
    this.logger.warn('RabbitMQ cancelled the consumer, consuming again', {
      queueName
    })
    void this.recover()
  }

  /**
   * Consumes again, backing off until the service queue exists and the broker accepts the consumer. If the channel is lost
   * meanwhile, it carries on once it's reopened. It isn't limited by `maxRetries`: sends still work, so nothing
   * would show that the transport had stopped receiving for good. It ends when the transport stops, or gives up on the
   * connection.
   */
  private async recover(): Promise<void> {
    const { queueName } = this.definition
    const recovery = Symbol('consumer recovery')
    this.setRecovery(recovery)
    const isNeeded = () =>
      this.recovery === recovery &&
      this.isStarted &&
      this.connection.isRecoverable &&
      !this.current

    let attempt = 1
    while (isNeeded()) {
      try {
        await this.serviceQueue.restoreForConsumer()
        // Only now, since the channel may have been lost and reopened meanwhile
        await this.getChannel()
        if (await this.consumeOnNewChannel(isNeeded)) {
          this.notReceivingLog.reset()
          this.logger.info('RabbitMQ consumer restored', { queueName })
        }
      } catch (error) {
        this.serviceQueue.consumeFailed(error)
        if (isNeeded()) {
          this.interrupted = {
            since: this.interrupted?.since ?? new Date(),
            isQueueMissing: error instanceof ResourcesNotProvisioned,
            code: codeOf(error)
          }
          this.logNotReceiving(attempt, error)
        }
      }
      if (isNeeded()) {
        attempt = await this.connection.waitBeforeRecovering(attempt)
      }
    }

    if (this.recovery === recovery) {
      this.setRecovery(undefined)
    }
  }

  private setRecovery(recovery: symbol | undefined): void {
    this.recovery = recovery
    this.serviceQueue.consumerRecovering(!!recovery)
  }

  /**
   * Consumes on a new channel, and uses it instead of the current one if the broker accepts the consumer. If it doesn't,
   * it closes the channel, and that mustn't be one that messages being handled still have to be settled on.
   * @param isNeeded whether to consume once the channel is open
   * @returns whether it's consuming
   */
  private async consumeOnNewChannel(isNeeded: () => boolean): Promise<boolean> {
    const channel = await this.openChannel()
    if (!channel) {
      return false
    }
    if (!isNeeded()) {
      abandonChannel(channel)
      return false
    }
    await this.consume(channel)
    if (this.current?.channel !== channel) {
      // Stopped, cancelled or lost meanwhile
      this.deliveries.retire(channel)
      return false
    }
    const previous = this.channel
    this.channel = channel
    if (previous) {
      this.deliveries.retire(previous)
    } else {
      this.channelEvents.emit(CHANNEL_OPENED, channel)
    }
    return true
  }

  /**
   * Consumes from the service queue, unless the transport is stopped, the channel has closed or it's already consuming
   */
  private async consume(channel: Channel): Promise<void> {
    if (!this.isStarted || !this.deliveries.isOpen(channel) || this.current) {
      return
    }
    // The tag is chosen here rather than by the broker, so stop() can cancel a consumer that's still being made
    const consumer: QueueConsumer = { channel, tag: randomUUID() }
    this.current = consumer
    this.serviceQueue.consuming(true)
    try {
      await this.consumeWith(consumer)
      if (this.current === consumer) {
        this.interrupted = undefined
        this.lastAcceptedAt = new Date()
      }
    } catch (error) {
      if (this.current === consumer) {
        this.current = undefined
        this.serviceQueue.consuming(false)
      }
      throw error
    }
  }

  private async consumeWith(consumer: QueueConsumer): Promise<void> {
    const { channel, tag } = consumer
    const countHeader =
      this.definition.queueType === 'quorum'
        ? deliveryCountHeaderOf(channel.connection.serverProperties.version)
        : undefined
    await channel.consume(
      this.definition.queueName,
      (msg: ConsumeMessage | null) => {
        if (!msg) {
          this.consumerEnded(consumer)
          return
        }
        dropSentDeliveryCounts(msg, countHeader)
        this.deliveryCheck.delivered()
        this.deliveries.received(msg, channel)
        this.unread.push(msg)
        this.unreadEvents.emit(UnreadEvent.Pushed)
      },
      { noAck: false, consumerTag: tag }
    )
  }

  private logNotReceiving(attempt: number, error: unknown): void {
    if (isChannelLost(error)) {
      // Losing the channel is logged on its own, and says nothing about the queue
      this.logger.debug('Channel was lost while consuming again', {
        attempt,
        error: serializeError(error)
      })
      return
    }
    this.notReceivingLog.log(
      'Could not consume from the RabbitMQ queue, so no messages are being received. Trying again',
      {
        queueName: this.definition.queueName,
        attempt,
        error: serializeError(error)
      }
    )
  }
}
