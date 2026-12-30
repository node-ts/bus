/**
 * Thrown by `bus.listParkedMessages()`, `bus.replayParkedMessages()` and `bus.removeParkedMessages()` when they're given
 * options they can't use
 */
export class ParkedMessagesOptionsInvalid extends Error {
  /**
   * @param problem what's wrong with the options
   * @param help how to fix it
   */
  constructor(
    readonly problem: string,
    readonly help: string
  ) {
    super(`The options for parked messages can't be used: ${problem}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
