import type { RabbitMqQueueType } from '../rabbitmq-transport-configuration'

const DOCS = 'https://node-ts.github.io/bus/transports/rabbitmq'

/**
 * Thrown when provisioning finds that the service queue exists as another type of queue than the one configured, or with
 * other settings. RabbitMQ can't change those. Nothing else is declared, and the queue and its messages are left as they
 * are.
 */
export class RabbitMqQueueMismatch extends Error {
  readonly help: string

  /**
   * @param queueName the service queue
   * @param queueType the configured `queueType`
   * @param existingType the `queueType` that the existing queue can be used with, or undefined if there's none
   */
  constructor(
    readonly queueName: string,
    readonly queueType: RabbitMqQueueType,
    readonly existingType: RabbitMqQueueType | undefined
  ) {
    super(
      `RabbitMqTransport can't declare ${queueName} as a ${queueType} queue, since it exists ${existingType ? `as a ${existingType} queue` : 'with other settings'}`
    )
    this.help = existingType
      ? `Set \`queueType: '${existingType}'\` in the RabbitMqTransportConfiguration to keep using it. See ${DOCS}#queue-types.`
      : `RabbitMQ can't change the settings of a queue, so the service needs a queue with a new name. See ${DOCS}#moving-to-a-new-queue for how to move to one without losing messages.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
