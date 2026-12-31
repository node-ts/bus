import { Milliseconds } from '@node-ts/bus-core'

/**
 * The longest Pub/Sub can be told to hold a message for. It's in a file of its own so that a test can shorten it.
 */
export const MAX_HOLD_MS: Milliseconds = 600_000
