import type { Persistence } from '../workflow/persistence'

/**
 * A persistence that can park stored messages that the transport keeps refusing
 */
export type ParkingStore = Required<
  Pick<
    Persistence,
    | 'recordRefusedOutgoingMessages'
    | 'listParkedOutgoingMessages'
    | 'replayParkedOutgoingMessages'
    | 'removeParkedOutgoingMessages'
  >
>

/**
 * Whether a persistence can park messages, which takes all four methods: one that only parks them would leave no way to
 * send them again
 */
export const isParkingStore = (
  persistence: Persistence
): persistence is Persistence & ParkingStore =>
  typeof persistence.recordRefusedOutgoingMessages === 'function' &&
  typeof persistence.listParkedOutgoingMessages === 'function' &&
  typeof persistence.replayParkedOutgoingMessages === 'function' &&
  typeof persistence.removeParkedOutgoingMessages === 'function'
