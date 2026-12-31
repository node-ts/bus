import {
  WorkflowKeysNotSupported,
  WorkflowKeysNotSupportedReason
} from './error'
import { Persistence } from './persistence'

type SavesState = Pick<Persistence, 'saveWorkflowState' | 'insertWorkflowState'>

/**
 * On an `insertWorkflowState`, the `saveWorkflowState` it was made with. An object literal has both as its own, and so has
 * a copy that something overrode one in, so where they are says nothing.
 */
const MADE_WITH = Symbol('madeWith')

/**
 * Notes that the two methods of an object literal belong together, so that a copy which overrides only one is recognised
 * @param target an object with both methods
 * @returns the same object
 */
export const pairSaveAndInsert = <T extends Required<SavesState>>(
  target: T
): T => {
  Object.assign(target.insertWorkflowState, {
    [MADE_WITH]: target.saveWorkflowState
  })
  return target
}

/**
 * Finds a method on an object or its prototypes
 * @returns how many prototypes away it is, starting from the object itself, and whether it's what the object gives out,
 * which a Proxy can change
 */
const findMethod = (
  target: object,
  method: keyof SavesState
): { depth: number; isAsDeclared: boolean } => {
  let depth = 0
  for (
    let owner: object | null = target;
    owner;
    owner = Object.getPrototypeOf(owner) as object | null
  ) {
    const declared = Object.getOwnPropertyDescriptor(owner, method)
    if (declared) {
      return {
        depth,
        isAsDeclared:
          !('value' in declared) ||
          declared.value === (target as SavesState)[method]
      }
    }
    depth++
  }
  return { depth, isAsDeclared: true }
}

/**
 * Whether something overrides `saveWorkflowState`, such as to encrypt what's saved, and leaves `insertWorkflowState` as it
 * was
 */
const isOnlySaveOverridden = (target: SavesState): boolean => {
  const madeWith = (
    target.insertWorkflowState as { [MADE_WITH]?: unknown } | undefined
  )?.[MADE_WITH]
  if (madeWith !== undefined) {
    return madeWith !== target.saveWorkflowState
  }
  const save = findMethod(target, 'saveWorkflowState')
  const insert = findMethod(target, 'insertWorkflowState')
  return (
    save.depth < insert.depth || (!save.isAsDeclared && insert.isAsDeclared)
  )
}

/**
 * Checks that a persistence, or a transaction of one, can keep the keys of workflows unique, and that nothing that
 * overrides `saveWorkflowState`, such as a subclass that encrypts what's saved, is bypassed by `insertWorkflowState`
 * @param target the persistence or transaction
 * @param persistenceName the class name of the persistence, for the error
 * @param workflowName the workflow that needs it, for the error
 * @param isTransaction whether `target` is a transaction
 * @throws WorkflowKeysNotSupported if it can't, or something is
 */
export const assertWorkflowKeysSupported = (
  target: SavesState,
  persistenceName: string,
  workflowName: string,
  isTransaction = false
): void => {
  if (typeof target.insertWorkflowState !== 'function') {
    throw new WorkflowKeysNotSupported(
      persistenceName,
      isTransaction
        ? WorkflowKeysNotSupportedReason.NotImplementedInTransaction
        : WorkflowKeysNotSupportedReason.NotImplemented,
      workflowName
    )
  }
  if (isOnlySaveOverridden(target)) {
    throw new WorkflowKeysNotSupported(
      persistenceName,
      WorkflowKeysNotSupportedReason.OnlySaveOverridden,
      workflowName
    )
  }
}
