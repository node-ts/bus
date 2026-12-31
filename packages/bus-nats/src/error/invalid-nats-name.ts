/**
 * Thrown when a name can't be used in the names of streams, consumers and subjects, because it's empty, or longer than the
 * 255 characters that NATS allows once it's encoded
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
    super(
      value === ''
        ? `NatsTransport's ${kind} can't be empty`
        : `NatsTransport can't use the ${kind} "${value.slice(0, 100)}${value.length > 100 ? '…' : ''}", since it's longer than ${maxLength} characters once it's encoded`
    )
    this.help = `Use a shorter ${kind}, such as "order-booking-service". Letters, digits, "-", "_", "@" and ":" take one character each. Spaces, ".", "*", ">", "%" and characters outside ASCII are encoded, and take at least three.`
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
