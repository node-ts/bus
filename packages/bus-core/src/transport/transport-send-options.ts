import { Milliseconds } from '../util'

/**
 * Native headers for a transport to send with a message, set by outgoing middleware. Each transport writes them in
 * its own way, such as AMQP headers on RabbitMQ or SNS message attributes on SQS.
 */
export type TransportHeaders = Record<string, string | number | boolean>

/**
 * Options for how a transport sends or publishes one message, beyond its attributes
 */
export interface TransportSendOptions {
  /**
   * Native headers to send with the message, as set by outgoing middleware. A transport throws
   * `TransportHeaderReserved` for a name it uses itself.
   */
  headers?: TransportHeaders | undefined

  /**
   * How long the bus waits for this send, in milliseconds. It's only set for a message the bus has stored, which it
   * sends again if this send fails: one sent from a handler or `bus.transaction()` with `withOutbox()`, or one sent with
   * `deliverAfter` or `deliverAt`.
   *
   * A transport that holds messages back, such as while it reconnects, must reject within this time, and must not
   * send the message after that. Otherwise it's sent twice. A transport that doesn't hold messages back can ignore it.
   *
   * When it isn't set, nothing else will send the message, so wait for as long as it takes.
   */
  timeoutMs?: Milliseconds | undefined
}
