/**
 * What to do about each AMQP reply code RabbitMQ refuses a declare or bind with
 */
const HELP: Record<number, string> = {
  403: 'Grant the user of the connection the configure, write and read permissions that provisioning needs on the exchanges and queues of the bus, or provision them with `bus provision` instead of withAutoProvision().',
  405: 'Another connection has exclusive use of the queue that error names. Close that connection, so that the queue is deleted and the bus can declare its own.',
  406: 'The queue or exchange that error names exists with other settings. Delete it, once anything it holds has been moved, and the bus declares it again. Or recreate it with the settings that `bus provision --dry-run` lists.'
}

/**
 * Thrown by a send or publish of a message that this service handles, on a bus that uses `withAutoProvision()`, while
 * RabbitMQ refuses to let it declare its queues and bindings again. RabbitMQ would confirm the message, and then drop it
 * because no queue is bound to its exchange.
 */
export class RabbitMqTopologyRefused extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` of the message
   * @param messageId the message's `messageId`
   * @param queueName the service queue
   * @param mayArrive whether a queue may have the message from before the connection was lost, so sending it again could
   * repeat it
   * @param error the error RabbitMQ refused the topology with, which names what it refused
   */
  constructor(
    readonly messageName: string | undefined,
    readonly messageId: string | undefined,
    readonly queueName: string,
    readonly mayArrive: boolean,
    readonly error: Error & { code: number }
  ) {
    super(
      `RabbitMQ refused to declare what the service queue ${queueName} needs, so message ${messageName ?? 'of an unknown type'} (${messageId ?? 'no id'}) wasn't sent, as it could be lost: ${error.message}`
    )
    this.help = `${HELP[error.code] ?? 'See error for the cause.'} The bus keeps trying, so it doesn't need a restart. Then send the message again.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
