import { Persistence } from './persistence'

/**
 * How many buses use each persistence instance, so a persistence shared by several buses is only disposed by the
 * last of them. This holds no message or workflow state, and drops persistences that are garbage collected.
 */
const PERSISTENCE_USERS = new WeakMap<Persistence, number>()

/**
 * Counts a bus as using a persistence, until `removePersistenceUser()` is called for it
 */
export const addPersistenceUser = (persistence: Persistence): void => {
  PERSISTENCE_USERS.set(
    persistence,
    (PERSISTENCE_USERS.get(persistence) ?? 0) + 1
  )
}

/**
 * Stops counting a bus as using a persistence. Call it once for each bus, or a persistence another bus uses would seem
 * unused.
 * @returns how many other buses still use it
 */
export const removePersistenceUser = (persistence: Persistence): number => {
  const remainingUsers = (PERSISTENCE_USERS.get(persistence) ?? 1) - 1
  PERSISTENCE_USERS.set(persistence, remainingUsers)
  return remainingUsers
}

/**
 * Whether more than one bus in this process uses a persistence
 */
export const isPersistenceShared = (persistence: Persistence): boolean =>
  (PERSISTENCE_USERS.get(persistence) ?? 0) > 1
