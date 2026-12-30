/**
 * Why RabbitMQ didn't confirm a message
 */
export enum RabbitMqNotConfirmedReason {
  /**
   * The broker refused to keep it, such as when a queue is full
   */
  Nacked = 'nacked',

  /**
   * It can't be sent: it or its headers are too large, the user may not write to its exchange, or the channel or
   * connection was closed each time it was sent
   */
  Refused = 'refused',

  /**
   * The bus' time limit for a stored message passed, and the bus sends it again later. Or that for replaying a dead letter
   * did.
   */
  TimedOut = 'timed-out',

  /**
   * The bus was disposed first, or it was stopped and will send this stored message again later
   */
  Stopped = 'stopped'
}

const DESCRIPTIONS: Record<RabbitMqNotConfirmedReason, string> = {
  [RabbitMqNotConfirmedReason.Nacked]: 'refused to keep it',
  [RabbitMqNotConfirmedReason.Refused]: "can't accept it",
  [RabbitMqNotConfirmedReason.TimedOut]: "didn't confirm it in time",
  [RabbitMqNotConfirmedReason.Stopped]:
    "hadn't confirmed it when the bus stopped"
}

const HELP: Record<RabbitMqNotConfirmedReason, string> = {
  [RabbitMqNotConfirmedReason.Nacked]:
    'Check the queues the message is routed to. One that is full and has x-overflow set to reject-publish refuses new messages until it has room.',
  [RabbitMqNotConfirmedReason.Refused]:
    "See error for the cause. A message can have at most 56 KB of headers, its attributes and sticky attributes included, so put large data in the message itself. Its content is limited by the broker's max_message_size, and a raised limit is only noticed once the bus restarts. The user also needs write permission on the exchange. If the exchange doesn't exist, add the message to withSentMessages() where the bus is configured, unless the bus handles it or has message types for it, and run `bus provision` again.",
  [RabbitMqNotConfirmedReason.TimedOut]:
    'The bus has stored the message and sends it again later, so nothing needs to be done. If it keeps happening, check the broker is reachable and has no memory or disk alarm.',
  [RabbitMqNotConfirmedReason.Stopped]:
    'A message the bus has stored is sent by another instance, or once the bus restarts. Any other has to be sent again. To avoid that, await each send before disposing the bus, or use withOutbox().'
}

const COPY_HELP: Partial<Record<RabbitMqNotConfirmedReason, string>> = {
  [RabbitMqNotConfirmedReason.Stopped]:
    'The message is still on the service queue, so RabbitMQ delivers it again and nothing needs to be done, unless that queue was deleted.',
  [RabbitMqNotConfirmedReason.TimedOut]:
    'Check that RabbitMQ is reachable and has no memory or disk alarm. While it has one, it takes no messages.'
}

/**
 * Thrown by a send, publish or reply when RabbitMQ didn't confirm that it has the message
 */
export class RabbitMqMessageNotConfirmed extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` of the message, or undefined for a copy of one that couldn't be parsed
   * @param messageId the message's `messageId`
   * @param destination the exchange, or the queue for a copy. For a reply, it says that it's the return address, without the
   * address itself, since the sender of the request chose it.
   * @param reason why it wasn't confirmed
   * @param mayArrive whether a queue may have it, or get it later, so sending it again could repeat it
   * @param error the error of the broker, the connection or amqplib, if there was one
   * @param isCopy whether it's a copy of a received message, which stays on its queue until the copy is confirmed
   */
  constructor(
    readonly messageName: string | undefined,
    readonly messageId: string | undefined,
    readonly destination: string,
    readonly reason: RabbitMqNotConfirmedReason,
    readonly mayArrive: boolean,
    readonly error?: unknown,
    readonly isCopy = false
  ) {
    const cause = error instanceof Error ? `: ${error.message}` : ''
    super(
      `RabbitMQ ${DESCRIPTIONS[reason]}: ${isCopy ? 'the copy of ' : ''}message ${messageName ?? 'of an unknown type'} (${messageId ?? 'no id'}) to ${destination}${cause}`
    )
    this.help = (isCopy && COPY_HELP[reason]) || HELP[reason]

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
