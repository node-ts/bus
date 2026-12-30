import { Logger } from '@node-ts/bus-core'
import {
  Channel,
  IllegalOperationError,
  Message as RabbitMqMessage
} from 'amqplib'
import { ignoreIllegalOperation } from './broker-error'
import { abandonChannel } from './rabbitmq-connection'

/**
 * Settles received messages. A message can only be acked or nacked on the channel it was received on, so this remembers
 * which that was. A channel that's replaced stays open until the messages received on it are settled, and then it's closed
 * (`retire`). Once a channel closes, the broker delivers its messages again, so settling them is skipped.
 */
export class RabbitMqDeliveries {
  private readonly closedChannels = new WeakSet<Channel>()
  /**
   * The channels that were replaced while messages received on them were being handled. Each is closed once they're
   * settled.
   */
  private readonly retiredChannels = new Set<Channel>()
  /**
   * How many messages received on each channel aren't settled
   */
  private readonly unsettledCounts = new WeakMap<Channel, number>()
  /**
   * The channel each message was received on
   */
  private readonly messageChannels = new WeakMap<RabbitMqMessage, Channel>()

  /**
   * @param currentChannel gets the channel to settle a message on if it isn't known where it was received
   * @param logger the transport's logger
   */
  constructor(
    private readonly currentChannel: () => Channel | undefined,
    private readonly logger: Logger
  ) {}

  /**
   * Remembers a message that was delivered
   */
  received(message: RabbitMqMessage, channel: Channel): void {
    this.messageChannels.set(message, channel)
    this.unsettledCounts.set(
      channel,
      (this.unsettledCounts.get(channel) ?? 0) + 1
    )
  }

  wasReceivedOn(message: RabbitMqMessage, channel: Channel): boolean {
    return this.messageChannels.get(message) === channel
  }

  /**
   * Called when a channel closes, whatever the reason
   */
  channelClosed(channel: Channel): void {
    this.closedChannels.add(channel)
    this.retiredChannels.delete(channel)
  }

  isOpen(channel: Channel): boolean {
    return !this.closedChannels.has(channel)
  }

  /**
   * Whether a channel was replaced, and is only open for its messages to be settled
   */
  isRetired(channel: Channel): boolean {
    return this.retiredChannels.has(channel)
  }

  /**
   * The channels that are still open because messages received on them aren't settled
   */
  get unsettledChannels(): Channel[] {
    return [...this.retiredChannels]
  }

  /**
   * Whether a message received on a channel hasn't been settled, such as while it's being handled
   */
  hasUnsettled(channel: Channel): boolean {
    return !!this.unsettledCounts.get(channel)
  }

  /**
   * Whether the channel a message was received on is still open
   */
  canSettle(message: RabbitMqMessage): boolean {
    const channel = this.channelOf(message)
    return !!channel && this.isOpen(channel)
  }

  /**
   * Closes a channel that's no longer consumed on, once the messages received on it are settled
   */
  retire(channel: Channel): void {
    if (!this.isOpen(channel)) {
      return
    }
    this.retiredChannels.add(channel)
    this.closeIfSettled(channel)
  }

  /**
   * Acks or nacks a message on the channel it was received on. If that channel has closed, it logs a warning instead,
   * since the broker delivers the message again.
   * @param message the message as amqplib delivered it
   * @param action what's being done, for the warning, such as `deleted`
   * @param settle acks or nacks it on the channel it's given
   */
  settle(
    message: RabbitMqMessage,
    action: string,
    settle: (channel: Channel) => void
  ): void {
    const channel = this.channelOf(message)
    const logStaleMessage = () =>
      this.logger.warn(
        `Message can't be ${action} because the channel it was received on has closed. The broker will redeliver it`,
        { messageId: message.properties.messageId }
      )

    if (!channel || !this.isOpen(channel)) {
      logStaleMessage()
      return
    }

    try {
      settle(channel)
      this.countSettled(channel)
    } catch (error) {
      if (!(error instanceof IllegalOperationError)) {
        throw error
      }
      // The channel is closing but hasn't emitted 'close' yet
      logStaleMessage()
    }
  }

  /**
   * Returns a message that wasn't read to its queue, or leaves it to the broker if its channel has closed
   */
  returnUnread(message: RabbitMqMessage): void {
    const channel = this.messageChannels.get(message)
    try {
      channel?.nack(message, false, true)
      this.countSettled(channel)
    } catch (error) {
      // The broker redelivers the messages of a closed channel itself
      ignoreIllegalOperation(error)
    }
  }

  private channelOf(message: RabbitMqMessage): Channel | undefined {
    return this.messageChannels.get(message) ?? this.currentChannel()
  }

  private closeIfSettled(channel: Channel): void {
    if (this.retiredChannels.has(channel) && !this.hasUnsettled(channel)) {
      this.retiredChannels.delete(channel)
      abandonChannel(channel)
    }
  }

  /**
   * Counts a message that was acked or nacked
   */
  private countSettled(channel: Channel | undefined): void {
    if (channel) {
      const count = this.unsettledCounts.get(channel) ?? 0
      this.unsettledCounts.set(channel, Math.max(0, count - 1))
      this.closeIfSettled(channel)
    }
  }
}
