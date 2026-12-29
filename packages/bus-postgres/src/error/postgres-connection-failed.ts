/**
 * Thrown by `bus.initialize()` and `bus.provision()` when an adapter can't connect to Postgres, such as because of a
 * wrong host, port or password. The error of the driver is its `cause`.
 */
export class PostgresConnectionFailed extends Error {
  readonly help: string
  /**
   * The code of the error that caused it, if it has one, such as `ECONNREFUSED`, or `28P01` for a wrong password
   */
  readonly code: string | undefined

  /**
   * @param adapterName the class that couldn't connect: `PostgresPersistence` or `PostgresTransport`
   * @param address the host and port it tried
   * @param cause the error of the driver
   */
  constructor(
    readonly adapterName: string,
    readonly address: string,
    cause: Error & { code?: string }
  ) {
    super(
      // Node.js gives no message when it tried several addresses, such as both of localhost's
      `${adapterName} can't connect to Postgres at ${address}: ${cause.message || cause.code}`,
      { cause }
    )
    this.code = cause.code
    this.help = `Check that Postgres is running, and the host, port, user, password and database in the \`connection\` setting of ${adapterName}, or of the pool it's given`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
