import { PeriodicTask } from '../util/periodic-task'
import { Persistence } from '../workflow/persistence'
import { INBOX_RETENTION_MS } from './inbox-retention'
import { isOutboxPersistence, OutboxPersistence } from './outbox-persistence'

/**
 * How often a started bus configured with `withOutbox()` or `withSchedule()`, or a scheduler, removes inbox records older than
 * `INBOX_RETENTION_MS`
 */
export const INBOX_CLEANUP_INTERVAL_MS = 60 * 60_000

/**
 * Up to this long is added at random to each wait between cleanups, including the first after the bus starts, so
 * the instances of a service started together don't clean up at once
 */
export const INBOX_CLEANUP_JITTER_MS = 5 * 60_000

/**
 * The most inbox records one call of `Persistence.removeIncomingMessagesBefore` removes, so each statement is short
 * and a cleanup can stop between them when the bus stops
 */
export const INBOX_CLEANUP_BATCH_SIZE = 1_000

/**
 * Removes the inbox records older than `INBOX_RETENTION_MS`, a batch at a time until none are left or the bus stops
 */
const inboxCleanup = (persistence: OutboxPersistence): PeriodicTask => ({
  name: 'the removal of old inbox records',
  intervalMs: INBOX_CLEANUP_INTERVAL_MS,
  jitterMs: INBOX_CLEANUP_JITTER_MS,
  run: async signal => {
    const before = new Date(Date.now() - INBOX_RETENTION_MS)
    while (!signal.aborted) {
      const removed = await persistence.removeIncomingMessagesBefore(
        before,
        INBOX_CLEANUP_BATCH_SIZE
      )
      if (removed < INBOX_CLEANUP_BATCH_SIZE) {
        return
      }
    }
  }
})

/**
 * The inbox cleanup a started bus runs, if it's configured with `withOutbox()` or `withSchedule()`, or is a scheduler, which
 * cleans up for buses that record messages but don't dispatch, such as those a receiver passes messages to
 */
export const inboxCleanupFor = (
  persistence: Persistence,
  usesOutbox: boolean,
  scheduler: boolean
): PeriodicTask | undefined =>
  (usesOutbox || scheduler) && isOutboxPersistence(persistence)
    ? inboxCleanup(persistence)
    : undefined
