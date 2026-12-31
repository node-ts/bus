import { Milliseconds } from '@node-ts/bus-core'
import {
  ABANDONED_DELIVERIES_ATTRIBUTE,
  DUE_AT_ATTRIBUTE,
  FAILED_ATTEMPTS_ATTRIBUTE,
  NativeAttributes
} from './message-attributes'

/**
 * How long before a copy is due it's kept here, rather than hidden by Pub/Sub, which counts in whole seconds
 */
export const WAIT_LOCALLY_MS: Milliseconds = 1_000

/**
 * The longest a message can wait until it's due. It's copied every 10 minutes meanwhile, so an attribute that says it's due in
 * a thousand years must not be believed.
 */
export const MAX_DELAY_MS: Milliseconds = 366 * 24 * 60 * 60 * 1_000

/**
 * What a delivery says about the message's earlier ones, and when it may be handled
 */
export interface Delivery {
  failedAttempts: number
  /**
   * `undefined` if Pub/Sub didn't count the deliveries
   */
  abandonedDeliveries: number | undefined
  /**
   * What the copy said when it was made, which `abandonedDeliveries` adds to
   */
  carriedAbandonedDeliveries: number
  /**
   * When it may be handled, if it's a copy with a delay
   */
  dueAt: number | undefined
}

/**
 * How much an instance's clock may differ from Pub/Sub's before the longest delay it asks for isn't believed
 */
const CLOCK_TOLERANCE_MS: Milliseconds = 60 * 60 * 1_000

const toCount = (value: string | undefined): number =>
  value !== undefined && /^\d{1,9}$/.test(value) ? Number(value) : 0

/**
 * Reads the counts of a delivery. Pub/Sub counts one for each time a message was delivered and not acknowledged, which
 * includes the one time that a copy was hidden until it's due.
 * @param received the attributes of the message, when it was published and Pub/Sub's count, which is 0 if it has none
 * @param isFromQueue whether it came through the service's own queue. Only the transport's copies have counts, and they
 * all go there, so what another sender writes on a message can't change how it's retried.
 */
export const readDelivery = (
  {
    attributes,
    publishedAt,
    deliveryAttempt
  }: {
    attributes: NativeAttributes
    publishedAt: Date
    deliveryAttempt: number
  },
  isFromQueue: boolean
): Delivery => {
  const own = isFromQueue ? attributes : {}
  const carried = toCount(own[ABANDONED_DELIVERIES_ATTRIBUTE])
  const due = Number(own[DUE_AT_ATTRIBUTE])
  const dueAt =
    Number.isSafeInteger(due) &&
    due > 0 &&
    due - publishedAt.getTime() <= MAX_DELAY_MS + CLOCK_TOLERANCE_MS
      ? due
      : undefined
  const wasHidden =
    dueAt !== undefined && dueAt - publishedAt.getTime() > WAIT_LOCALLY_MS
  return {
    failedAttempts: toCount(own[FAILED_ATTEMPTS_ATTRIBUTE]),
    abandonedDeliveries: deliveryAttempt
      ? carried + Math.max(0, deliveryAttempt - 1 - (wasHidden ? 1 : 0))
      : undefined,
    carriedAbandonedDeliveries: carried,
    dueAt
  }
}
