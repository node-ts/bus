/**
 * Thrown when a bus is asked for something that its configuration or state rules out, such as starting a send-only bus.
 * The message says what to do instead.
 */
export class InvalidOperation extends Error {
  constructor(message: string) {
    super(message)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
