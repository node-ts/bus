import { Serializer } from '../serialization'
import { createHash } from '../util/node-builtins'
import { WorkflowStateQuery } from './persistence'
import { toPersistedLookupValue } from './to-persisted-lookup-value'

/**
 * The longest text that can be a key, in UTF-16 code units
 */
const MAX_KEY_LENGTH = 512

/**
 * The value of a workflow's key, or what's wrong with it, in words that don't quote it
 */
export type WorkflowKeyValue =
  | { value: WorkflowStateQuery['value']; problem?: undefined }
  | { value?: undefined; problem: string }

/**
 * Names what a lookup returned that isn't a key. It never names a class: a message can hold an object whose
 * `constructor` is a value that its sender chose.
 */
const describeUnusable = (lookupResult: unknown): string => {
  if (lookupResult === undefined || lookupResult === null) {
    return String(lookupResult)
  }
  if (lookupResult === '') {
    return 'an empty string'
  }
  if (typeof lookupResult === 'number') {
    return "a number that isn't finite"
  }
  if (lookupResult instanceof Date) {
    return 'a Date that is invalid'
  }
  if (Array.isArray(lookupResult)) {
    return 'an array'
  }
  return typeof lookupResult === 'object'
    ? 'an object'
    : `a ${typeof lookupResult}`
}

/**
 * Converts what the `lookup` of a `startedBy` mapping returned to the value that's stored and compared, if every database
 * can keep it as a key
 * @param lookupResult what the lookup returned
 * @param serializer the serializer of the bus, which writes its workflow state
 * @returns the value, or why it can't be a key
 */
export const resolveWorkflowKeyValue = (
  lookupResult: unknown,
  serializer?: Serializer
): WorkflowKeyValue => {
  const value = toPersistedLookupValue(lookupResult, serializer)
  if (value === undefined) {
    return { problem: describeUnusable(lookupResult) }
  }
  if (typeof value === 'string') {
    if (value.length > MAX_KEY_LENGTH) {
      return {
        problem: `text of ${value.length} characters, more than the ${MAX_KEY_LENGTH} that fit`
      }
    }
    if (value.includes('\0')) {
      return { problem: 'text with a NUL character' }
    }
    if (!value.isWellFormed()) {
      return { problem: 'text with half of a surrogate pair' }
    }
  }
  return { value }
}

/**
 * Creates the key a persistence keeps unique: a hash, so that it has one length, databases that ignore case or trailing
 * spaces can't mix keys up, workflows whose states share a table don't share keys, and an error of the database only
 * quotes the hash
 * @param workflowStateName the `$name` of the workflow state
 * @param mapsTo the field that holds the key
 * @param value the value of the key, as it's stored
 * @returns 64 lowercase hex characters
 */
export const createWorkflowKey = (
  workflowStateName: string,
  mapsTo: string,
  value: WorkflowStateQuery['value']
): string =>
  createHash('sha256')
    .update(JSON.stringify([workflowStateName, mapsTo, value]))
    .digest('hex')
