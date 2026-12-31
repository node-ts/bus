import {
  WorkflowKeysNotSupported,
  WorkflowKeysNotSupportedReason
} from './error'
import { Persistence } from './persistence'

/**
 * How many prototypes away from an object the one that has a method is, starting from the object itself
 */
const depthOf = (target: object, method: string): number => {
  let depth = 0
  for (
    let owner: object | null = target;
    owner;
    owner = Object.getPrototypeOf(owner) as object | null
  ) {
    if (Object.hasOwn(owner, method)) {
      return depth
    }
    depth++
  }
  return Infinity
}

/**
 * Checks that a persistence, or a transaction of one, can keep the keys of workflows unique, and that nothing that
 * overrides `saveWorkflowState`, such as a subclass that encrypts what's saved, is bypassed by `insertWorkflowState`
 * @param target the persistence or transaction
 * @param persistenceName the class name of the persistence, for the error
 * @param isTransaction whether `target` is a transaction
 * @throws WorkflowKeysNotSupported if it can't, or something is
 */
export const assertWorkflowKeysSupported = (
  target: Pick<Persistence, 'insertWorkflowState'>,
  persistenceName: string,
  isTransaction = false
): void => {
  if (typeof target.insertWorkflowState !== 'function') {
    throw new WorkflowKeysNotSupported(
      persistenceName,
      isTransaction
        ? WorkflowKeysNotSupportedReason.NotImplementedInTransaction
        : WorkflowKeysNotSupportedReason.NotImplemented
    )
  }
  if (
    depthOf(target, 'saveWorkflowState') <
    depthOf(target, 'insertWorkflowState')
  ) {
    throw new WorkflowKeysNotSupported(
      persistenceName,
      WorkflowKeysNotSupportedReason.OnlySaveOverridden
    )
  }
}
