import { Milliseconds } from '../util'

/**
 * How far ahead of the clock a time may be that another instance wrote. A later one was written by a clock that was wrong.
 */
export const MAX_AHEAD_MS: Milliseconds = 60_000
