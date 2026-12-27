import { Logger, Milliseconds, serializeError } from '@node-ts/bus-core'
import { Channel, ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { randomUUID } from 'node:crypto'
import {
  ignoreIllegalOperation,
  isChannelLost,
  isQueueUnavailable
} from './broker-error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqDeliveries } from './rabbitmq-deliveries'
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
 * What the consumer needs from the rest of the transport
 */
export interface RabbitMqConsumerTransport {
  /**
   * Checks the service queue on a channel of its own
   * @returns why the broker says it can't be used, or undefined if it can
   */
  serviceQueueError(): Promise<unknown>
  /**
   * Checks the service queue exists, or declares it with the rest of the topology when the bus provisioned at startup
   * @throws if it's missing or refused
   */
  restoreServiceQueue(): Promise<void>
  /**
   * Called when the broker cancels the consumer, which it does when the queue is deleted
   */
  queueMayBeMissing(): void
  /**
   * Called when a channel closes, so the messages received on it can't be settled any more
   */
  channelLost(): void
  /**
   * Copies a message that wasn't read to another queue. It never throws.
   */
  keepUnread(message: ConsumeMessage): Promise<void>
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
export class RabbitMqConsumer {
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
  private current: { channel: Channel; tag: string } | undefined
  /**
   * The recovery of the consumer that's in progress, if any. Another one replaces it, and stopping ends it.
   */
  private recovery: symbol | undefined
  /**
   * Whether it had a consumer when it stopped, so the service queue was there and takes messages back
   */
  private wasConsuming = false
  private isStarted = false
  /**
   * The messages that were received but not read
   */
  private unread: ConsumeMessage[] = []
  private readonly unreadEvents = new EventEmitter()
  /**
   * The tags of the consumers that the broker cancelled. The queue that it delivered their messages from was probably
   * deleted, so it wouldn't take one back, even if there's a new queue with that name.
   */
  private readonly cancelledTags = new Set<string>()
  /**
   * Whether the broker's last answer was that the queue is only unavailable. It then has the messages that weren't settled,
   * so a copy of one would be another message.
   */
  private isQueueUnavailable = false
  /**
   * The copies being made of messages that weren't read, as their queue may be missing
   */
  private unreadCopies: Promise<void>[] = []
  private concurrency = 1
  private readonly notReceivingLog: RepeatedErrorLog

  /**
   * @param queueName the service queue
   * @param connection the connection to consume on
   * @param transport the rest of the transport
   * @param logger the transport's logger
   */
  constructor(
    private readonly queueName: string,
    private readonly connection: RabbitMqConnection,
    private readonly transport: RabbitMqConsumerTransport,
    private readonly logger: Logger
  ) {
    this.deliveries = new RabbitMqDeliveries(() => this.channel, logger)
    this.notReceivingLog = new RepeatedErrorLog(logger)
  }

  /**
   * Whether the service queue is known to exist, because it's consumed from, or was when the transport stopped
   */
  get isQueueThere(): boolean {
    return !!this.current || this.wasConsuming
  }

  /**
   * Whether it's trying to consume again
   */
  get isRecovering(): boolean {
    return !!this.recovery
  }

  /**
   * Whether it was started and not stopped since, even if it isn't consuming at the moment
   */
  get isRunning(): boolean {
    return this.isStarted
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
    this.wasConsuming = false
    const channel = await this.getChannel()
    try {
      if (await this.transport.serviceQueueError()) {
        if (this.connection.recovery.enabled) {
          // It retries in the background and logs its own errors
          void this.recover()
          return
        }
        await this.transport.restoreServiceQueue()
      }
      await this.consume(channel)
    } catch (error) {
      // A lost channel resumes consuming once it's reopened
      if (this.deliveries.isOpen(channel)) {
        this.isStarted = false
        throw error
      }
    }
  }

  /**
   * Cancels the consumer, releases the reads still waiting, and returns the messages that were received but not read
   * @param timeoutMs how long to wait for the broker to confirm the cancel
   */
  async stop(timeoutMs: Milliseconds): Promise<void> {
    this.isStarted = false
    const consumer = this.current
    this.wasConsuming = !!consumer
    // Cleared before waiting, so a start() in the meantime makes a consumer of its own
    this.current = undefined
    this.recovery = undefined
    // Each read that's still waiting returns undefined
    this.unreadEvents.emit(UnreadEvent.Stopped)
    const stopped = this.cancel(consumer)
    let timeout: NodeJS.Timeout | undefined
    const timedOut = new Promise<void>(resolve => {
      timeout = setTimeout(() => {
        this.logger.warn(
          'RabbitMQ did not confirm in time that it cancelled the consumer, so the transport stopped without waiting. The broker may be low on memory or disk',
          { queueName: this.queueName }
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
   */
  async unreadKept(): Promise<void> {
    await Promise.all(this.unreadCopies)
    this.unreadCopies = []
  }

  /**
   * Closes its channels, which sends the acks that are still buffered
   * @param deadline when to stop waiting, as a timestamp in milliseconds
   */
  async close(deadline: number): Promise<void> {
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
      deadline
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
   * Cancels a consumer, if there is one, then returns the messages that weren't read
   */
  private async cancel(
    consumer: { channel: Channel; tag: string } | undefined
  ): Promise<void> {
    if (consumer) {
      try {
        await consumer.channel.cancel(consumer.tag)
      } catch (error) {
        // The channel was lost, which ends its consumer too
        this.logger.debug('Could not cancel the RabbitMQ consumer', {
          error: serializeError(error)
        })
      }
    }
    // The broker can deliver messages until it confirms the cancel, so they're only returned now
    this.returnUnreadMessages()
  }

  /**
   * Returns the messages that were received but not read to the queue, other than those of the current consumer, which
   * there is if the transport started again before a slow broker confirmed the cancel. Those from a queue that may be gone
   * are copied elsewhere instead, since RabbitMQ would drop them without an error.
   */
  private returnUnreadMessages(): void {
    const isCurrent = (message: ConsumeMessage) =>
      message.fields.consumerTag === this.current?.tag
    const unreadMessages = this.unread.filter(message => !isCurrent(message))
    this.unread = this.unread.filter(isCurrent)
    for (const message of unreadMessages) {
      if (
        this.cancelledTags.has(message.fields.consumerTag!) &&
        !this.isQueueUnavailable
      ) {
        this.unreadCopies.push(this.transport.keepUnread(message))
      } else {
        this.deliveries.returnUnread(message)
      }
    }
    this.cancelledTags.clear()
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
    }
    if (this.connection.isClosing) {
      return
    }
    // Messages received on the closed channel can't be acked. The broker redelivers them.
    this.unread = this.unread.filter(
      message => !this.deliveries.wasReceivedOn(message, channel)
    )
    // So a copy that's held for one of them is given up
    this.transport.channelLost()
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
   * Called when the broker cancels the consumer, such as when the service queue is deleted or moves to another node.
   * The channel stays open, so messages already received are still handled and settled on it. Closing it would skip
   * the retry or dead letter copy of a message being handled, which a deleted queue can't redeliver.
   */
  private cancelledByBroker(): void {
    const { queueName } = this
    this.current = undefined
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
    const { queueName } = this
    const recovery = Symbol('consumer recovery')
    this.recovery = recovery
    const isNeeded = () =>
      this.recovery === recovery &&
      this.isStarted &&
      this.connection.isRecoverable &&
      !this.current

    let attempt = 1
    while (isNeeded()) {
      try {
        if (this.isQueueUnavailable) {
          // Declaring it wouldn't tell whether it's back with its messages, or gone with its node
          const error = await this.transport.serviceQueueError()
          this.isQueueUnavailable = isQueueUnavailable(error, queueName)
          if (!error) {
            this.cancelledTags.clear()
          }
        }
        await this.transport.restoreServiceQueue()
        // Only now, since the channel may have been lost and reopened meanwhile
        await this.getChannel()
        if (await this.consumeOnNewChannel(isNeeded)) {
          this.notReceivingLog.reset()
          this.logger.info('RabbitMQ consumer restored', { queueName })
        }
      } catch (error) {
        if (!isChannelLost(error)) {
          this.isQueueUnavailable = isQueueUnavailable(error, queueName)
        }
        if (isNeeded()) {
          this.logNotReceiving(attempt, error)
        }
      }
      if (isNeeded()) {
        attempt = await this.connection.waitBeforeRecovering(attempt)
      }
    }

    if (this.recovery === recovery) {
      this.recovery = undefined
    }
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
    const consumer = { channel, tag: randomUUID() }
    this.current = consumer
    try {
      await channel.consume(
        this.queueName,
        (msg: ConsumeMessage | null) => {
          if (!msg) {
            this.cancelledTags.add(consumer.tag)
            this.isQueueUnavailable = false
            this.transport.queueMayBeMissing()
            // stop() may have cancelled it already
            if (this.current === consumer) {
              this.cancelledByBroker()
            } else {
              this.wasConsuming = false
            }
            return
          }
          this.deliveries.received(msg, channel)
          this.unread.push(msg)
          this.unreadEvents.emit(UnreadEvent.Pushed)
        },
        { noAck: false, consumerTag: consumer.tag }
      )
    } catch (error) {
      if (this.current === consumer) {
        this.current = undefined
      }
      throw error
    }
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
        queueName: this.queueName,
        attempt,
        error: serializeError(error)
      }
    )
  }
}
