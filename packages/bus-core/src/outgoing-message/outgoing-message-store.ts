import type { Persistence } from '../workflow/persistence'

/**
 * A persistence that stores messages to send later
 */
export type OutgoingMessageStore = Required<
  Pick<
    Persistence,
    | 'storeOutgoingMessages'
    | 'claimDueOutgoingMessages'
    | 'deleteOutgoingMessages'
    | 'releaseOutgoingMessages'
  >
>

/**
 * Whether a persistence can store messages to send later
 */
export const isOutgoingMessageStore = (
  persistence: Persistence
): persistence is Persistence & OutgoingMessageStore =>
  typeof persistence.storeOutgoingMessages === 'function' &&
  typeof persistence.claimDueOutgoingMessages === 'function' &&
  typeof persistence.deleteOutgoingMessages === 'function' &&
  typeof persistence.releaseOutgoingMessages === 'function'
