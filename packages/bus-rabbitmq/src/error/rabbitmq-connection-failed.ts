/**
 * Thrown by `bus.initialize()` and `bus.provision()` when the transport can't connect to RabbitMQ, such as because of a
 * wrong host, port or password. The error of the driver is its `cause`.
 */
export class RabbitMqConnectionFailed extends Error {
  readonly help =
    'Check that RabbitMQ is running, and the host, port, user, password and virtual host in the `connectionString` setting of RabbitMqTransport'
  /**
   * The code of the error that caused it, if it has one, such as `ECONNREFUSED`. RabbitMQ refusing the user has none.
   */
  readonly code: string | undefined

  /**
   * @param address the host and port it tried, if the connection string has them
   * @param cause the error of the driver
   */
  constructor(
    readonly address: string | undefined,
    cause: Error & { code?: string }
  ) {
    super(
      // Node.js gives no message when it tried several addresses, such as both of localhost's
      `RabbitMqTransport can't connect to RabbitMQ${address ? ` at ${address}` : ''}: ${cause.message || cause.code}`,
      { cause }
    )
    this.code = cause.code
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
