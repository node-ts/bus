/**
 * Thrown when a received message can't be read, such as when its body isn't JSON, so the transport dead-letters it. It
 * doesn't quote the message, since errors are logged.
 */
export class ReceivedMessageInvalid extends Error {
  readonly help: string

  /**
   * @param problem what can't be read and why, which ends the error's message. Leave out what the message holds.
   * @example new ReceivedMessageInvalid("its body isn't JSON")
   */
  constructor(readonly problem: string) {
    super(`The received message can't be read: ${problem}`)
    this.help =
      'Check what sent it. A bus writes the body of a message as a JSON object with its $name. The message is on the dead letter queue as it was received.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
