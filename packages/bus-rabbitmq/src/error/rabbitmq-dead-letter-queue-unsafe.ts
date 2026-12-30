/**
 * Thrown when listing, replaying or removing dead letters could make RabbitMQ delete some. AMQP can't show a message
 * without taking it, and a quorum queue deletes one that's returned more often than its delivery limit allows. Every dead
 * letter that was taken before this was thrown is back in the queue.
 */
export class RabbitMqDeadLetterQueueUnsafe extends Error {
  readonly help: string

  /**
   * @param queueName the dead letter queue
   * @param deliveryLimit after how many deliveries it deletes a message, or undefined if that isn't known
   * @param deliveryCount how many of those a dead letter has had, if that's too many. It's undefined if none was taken.
   * @param messageId the `messageId` of that dead letter
   */
  constructor(
    readonly queueName: string,
    readonly deliveryLimit: number | undefined,
    readonly deliveryCount?: number,
    readonly messageId?: string
  ) {
    super(
      `RabbitMqTransport can't look at the dead letters in ${queueName}, since RabbitMQ could delete them. ${
        deliveryCount !== undefined
          ? `Message ${messageId ?? 'without an id'} was already taken and returned ${deliveryCount} times, and ${deliveryLimit === undefined ? "the queue's delivery limit isn't known" : `its delivery limit is ${deliveryLimit}`}.`
          : deliveryLimit === undefined
            ? "The management API doesn't say what its delivery limit is."
            : `Its delivery limit is ${deliveryLimit}, and each look can count as a delivery.`
      }`
    )
    this.help = [
      ...(deliveryLimit === undefined
        ? [
            'Set managementUrl in the RabbitMqTransportConfiguration to the management API of the same broker, so that the limit can be read. If it is set, try again in 10 seconds, which is how long that can take to know a new queue.'
          ]
        : []),
      `Raise the limit with a policy: rabbitmqctl set_policy dead-letters '^${queueName.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}$' '{"delivery-limit": 1000000}' --apply-to quorum_queues. It can take 10 seconds before that's seen, and it needs managementUrl.`,
      'If the queue was declared with a lower x-delivery-limit, or an operator policy sets one, that still wins: move the messages with a shovel instead. See https://node-ts.github.io/bus/guide/dead-letters#rabbitmq'
    ].join(' ')

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
