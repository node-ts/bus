/**
 * Thrown when the transport isn't configured with the URL of RabbitMQ's management API, and needs it for what AMQP can't
 * tell: `prune()` lists the bindings of its queue, and before RabbitMQ 4.3, the methods for dead letters read the delivery
 * limit of the dead letter queue
 */
export class RabbitMqManagementUrlMissing extends Error {
  readonly help: string

  /**
   * @param queueName the name of the queue to read about
   * @param purpose what it's needed for
   */
  constructor(
    readonly queueName: string,
    readonly purpose: 'prune' | 'dead-letters' = 'prune'
  ) {
    super(
      purpose === 'prune'
        ? `RabbitMqTransport can't prune the bindings of the queue ${queueName}, since it isn't configured with a managementUrl`
        : `RabbitMqTransport can't look at the dead letters in ${queueName}, since it isn't configured with a managementUrl. Before RabbitMQ 4.3 each look counts as a delivery, and it can't tell after how many RabbitMQ deletes them.`
    )
    this.help =
      "Set managementUrl in the RabbitMqTransportConfiguration to the broker's management API, such as `http://rabbitmq:15672`, with the management plugin enabled. Its user and vhost come from connectionString unless the URL has a user of its own, and the user needs the management tag and access to the vhost."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
