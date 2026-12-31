/**
 * Thrown when `NatsTransport` is used before it's connected, or once its connection is closed
 */
export class NatsTransportNotConnected extends Error {
  readonly help =
    'Await bus.initialize() before sending messages, and send none after bus.dispose(). If neither is the cause, the connection was closed for good, which needs a `connection` option such as `maxReconnectAttempts` or `reconnect: false`.'

  constructor() {
    super('NatsTransport is not connected to NATS')
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
