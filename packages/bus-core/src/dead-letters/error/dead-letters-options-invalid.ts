/**
 * Thrown by `bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` when they're given options
 * they can't use
 */
export class DeadLettersOptionsInvalid extends Error {
  /**
   * @param problem what's wrong with the options
   * @param help how to fix it
   */
  constructor(
    readonly problem: string,
    readonly help: string
  ) {
    super(`The options for dead letters can't be used: ${problem}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
