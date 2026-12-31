const describeProblem = (
  kind: string,
  value: string,
  maxLength: number
): string => {
  if (value === '') {
    return `needs a ${kind} that isn't empty`
  }
  if (!value.isWellFormed()) {
    return `can't use a ${kind} with half of a surrogate pair, since it couldn't be told from others`
  }
  const quoted = value.length > 100 ? `${value.slice(0, 100)}…` : value
  return `can't use the ${kind} "${quoted}", since it's longer than ${maxLength} characters once it's encoded`
}

/**
 * Thrown when a name can't be used in the names of streams, consumers and subjects, because it's empty, has half of a
 * surrogate pair, or is too long once it's encoded for the 255 characters that NATS allows in a name
 */
export class InvalidNatsName extends Error {
  readonly help: string

  /**
   * @param kind what it's the name of
   * @param value the name that was given
   * @param maxLength the most characters it can have, once those that NATS reserves are encoded as three each
   */
  constructor(
    readonly kind: 'queueName' | 'prefix' | 'message name',
    readonly value: string,
    readonly maxLength: number
  ) {
    super(`NatsTransport ${describeProblem(kind, value, maxLength)}`)
    this.help = `Use a shorter ${kind}, such as "order-booking-service". Letters, digits, "-", "_", "@" and ":" take one character each. Spaces, ".", "*", ">", "%", "=", "~" and characters outside ASCII are encoded, and take at least three.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
