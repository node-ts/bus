import { MessageAttributes } from '@node-ts/bus-messages'

/**
 * A message as `NatsTransport` received it, which is the `raw` of its transport message
 */
export interface NatsTransportMessage {
  /**
   * Identifies the message: its stream, its sequence in that, and when it was stored, since a stream can be created again
   */
  id: string

  /**
   * The stream it was received from
   */
  stream: string

  /**
   * The consumer it was received through
   */
  consumer: string

  /**
   * The subject it was published to
   */
  subject: string

  /**
   * Its body, as it was received
   */
  data: Uint8Array

  /**
   * Its native headers, including those of the transport and of NATS. Each can have several values. There are none if they
   * can't be read.
   */
  headers: ReadonlyMap<string, readonly string[]>

  /**
   * The attributes it was sent with, from its `bus-attributes` header
   */
  attributes: MessageAttributes

  /**
   * How many times handling it has failed, from its `bus-failed-attempts` header
   */
  failedAttempts: number

  /**
   * How many deliveries in a row, before this one, were never settled, such as one to a process that stopped
   */
  abandonedDeliveries: number

  /**
   * The subject that settles it
   */
  ackSubject: string

  /**
   * Until when NATS certainly leaves it with this process, on the clock of `performance.now()`. It changes when the message is
   * renewed. After that, NATS may have delivered it again, so it isn't put back or dead-lettered.
   */
  heldUntil: number
}
