import { inspect } from '../../util/node-builtins'

/**
 * What each argument of `withWideEvents()` has to be
 */
const EXPECTED = {
  report: 'a function',
  sampleSuccesses: 'a number from 0 to 1',
  slowerThanMs: 'a number of 0 or more'
} as const

/**
 * Thrown when `withWideEvents()` is given a function or option it can't use, such as a `sampleSuccesses` of `NaN` from an
 * environment variable that isn't set. Events would otherwise go missing without a word.
 */
export class WideEventsOptionsInvalid extends Error {
  readonly help =
    'Pass a function and, if you like, options, such as withWideEvents(event => logger.info(event), { sampleSuccesses: 0.01,' +
    ' slowerThanMs: 1_000 }), which reports 1% of the successes. Number() returns NaN for an environment variable that' +
    " isn't set, so give it a default."

  /**
   * @param option what's wrong: `report` for the function, or the name of the option
   * @param value what was passed
   */
  constructor(
    readonly option: keyof typeof EXPECTED,
    readonly value: unknown
  ) {
    super(
      `withWideEvents() takes ${EXPECTED[option]} as its ${option === 'report' ? 'first argument' : option}, but was given ${inspect(value)}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
