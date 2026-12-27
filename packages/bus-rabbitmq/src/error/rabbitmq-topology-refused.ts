/**
 * What to do about each AMQP reply code RabbitMQ refuses a declare or bind with
 */
const HELP: Record<number, string> = {
  404: 'A queue that the bus needs is missing, such as because the node that has it is down. Bring that node back, or if it is gone for good, delete the queue so that the bus can declare it again.',
  403: 'Grant the user of the connection the configure, write and read permissions that provisioning needs on the exchanges and queues of the bus, or provision them with `bus provision` instead of withAutoProvision().',
  405: 'Another connection has exclusive use of the queue that error names. Close that connection, so that the queue is deleted and the bus can declare its own.',
  406: 'The queue or exchange that error names exists with other settings. Delete it, once anything it holds has been moved, and the bus declares it again. Or recreate it with the settings that `bus provision --dry-run` lists.'
}

/**
 * Thrown by a send or publish of a message that this service handles, on a bus that uses `withAutoProvision()`, while
 * RabbitMQ refuses to let it declare its queues and bindings again. RabbitMQ would confirm the message, and then drop it
 * because no queue is bound to its exchange.
 *
 * While a queue can't be found, such as when its node is down, a send waits instead, and only rejects with this if the bus
 * stops first. A message that was going to be retried is dead-lettered with this error then.
 */
export class RabbitMqTopologyRefused extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` of the message
   * @param messageId the message's `messageId`
   * @param queueName the service queue
   * @param mayArrive whether a queue may have the message from before the connection was lost, so sending it again could
   * repeat it
   * @param error the error RabbitMQ refused the topology with, which names what it refused. It's undefined if the bus
   * stopped before RabbitMQ answered.
   * @param hasStopped whether the message was waiting for RabbitMQ to accept the topology when the bus stopped
   * @param isCopy whether it's a received message that was going to be retried, which is dead-lettered instead
   */
  constructor(
    readonly messageName: string | undefined,
    readonly messageId: string | undefined,
    readonly queueName: string,
    readonly mayArrive: boolean,
    readonly error: (Error & { code: number }) | undefined,
    readonly hasStopped = false,
    readonly isCopy = false
  ) {
    const reason = hasStopped
      ? `The bus stopped before RabbitMQ could declare what the service queue ${queueName} needs`
      : `RabbitMQ refused to declare what the service queue ${queueName} needs`
    const cause = error ? `: ${error.message}` : ''
    super(
      `${reason}, so message ${messageName ?? 'of an unknown type'} (${messageId ?? 'no id'}) wasn't ${isCopy ? 'returned to be retried' : 'sent'}, as it could be lost${cause}`
    )
    this.help = [
      HELP[error?.code ?? 404] ?? 'See error for the cause.',
      ...(hasStopped
        ? []
        : ["The bus keeps trying, so it doesn't need a restart."]),
      isCopy
        ? 'Then move the message from the dead letter queue back to the service queue.'
        : 'Then send the message again.'
    ].join(' ')

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
