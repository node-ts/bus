import { Milliseconds } from './milliseconds'

/**
 * The longest timer Node.js supports. It runs a longer one straight away.
 */
export const MAX_TIMER_MS: Milliseconds = 2 ** 31 - 1
