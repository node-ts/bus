/**
 * Thrown when Redis doesn't let the transport's user list, replay or remove dead letters. Nothing was changed.
 */
export class RedisDeadLettersForbidden extends Error {
  readonly help =
    'A service only needs to add dead letters, so its user may not be allowed to read them. Use a user that also has `+xrange` and `+xrevrange`, on top of the rules that `bus provision --permissions` lists for the service: `ACL SETUSER <user> +xrange +xrevrange`.'

  /**
   * Tells the bus that the dead letter is as it was
   */
  readonly isDeadLetterUnchanged = true

  /**
   * @param cause the error of Redis, which names the command or key
   */
  constructor(readonly cause: Error) {
    super(
      `RedisTransport isn't allowed to list or change dead letters: ${cause.message}`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
