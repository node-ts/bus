import { summarizeError } from '../../util/error-text'

/**
 * Thrown by `bus.replayDeadLetters()` and `bus.removeDeadLetters()` when they stopped part way, such as because the
 * connection was lost. No dead letter is lost by that. The ones in neither `changed` nor `inDoubt` are still dead letters,
 * though the broker can take a while to show them again.
 */
export class DeadLettersIncomplete extends Error {
  readonly help: string

  /**
   * @param action what was being done with them
   * @param changed the ids of the dead letters that were replayed or removed before it stopped
   * @param inDoubt the id of the one that was in hand, if the broker may have changed it. One that was being replayed can
   * then be in both the service's queue and the dead letter queue.
   * @param cause what it stopped with
   */
  constructor(
    readonly action: 'replay' | 'remove',
    readonly changed: string[],
    readonly inDoubt: string | undefined,
    readonly cause: unknown
  ) {
    super(
      `${action === 'replay' ? 'Replaying' : 'Removing'} dead letters stopped after ${changed.length}${inDoubt === undefined ? '' : `, with ${inDoubt} in doubt`}: ${summarizeError(cause)}`
    )
    const causeHelp = (cause as { help?: unknown } | undefined)?.help
    this.help = [
      ...(typeof causeHelp === 'string' ? [causeHelp] : []),
      ...(inDoubt === undefined
        ? []
        : [
            action === 'replay'
              ? `RabbitMQ or SQS may have put ${inDoubt} in the service's queue and kept the dead letter too. List the dead letters again: if it's still there, check whether the service has handled it before you replay it, since that would repeat it.`
              : `${inDoubt} may be removed or not. List the dead letters again to see.`
          ]),
      'The rest are still dead letters. List them again, then run it for those.'
    ].join(' ')

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
