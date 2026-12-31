import type { Document, MongoError, MongoErrorLabel } from 'mongodb'

/**
 * Whether an error was thrown by the mongodb driver, whichever copy of it. An application's `MongoClient` can come
 * from another copy than the persistence's, whose errors aren't an `instanceof` this one's `MongoError`. Only the
 * driver's errors have `hasErrorLabel()`: others can have the same `code`, such as those of Node.js or Postgres.
 */
const isDriverError = (error: unknown): error is MongoError =>
  error instanceof Error &&
  typeof (error as Partial<MongoError>).hasErrorLabel === 'function'

/**
 * Whether an error is the driver's, with one of MongoDB's error codes
 * @param error what was thrown
 * @param code the code to look for, such as 112 for a write conflict
 */
export const hasDriverErrorCode = (error: unknown, code: number): boolean =>
  isDriverError(error) && error.code === code

/**
 * Whether an error is the driver's, with one of the labels that say how to handle it
 * @param error what was thrown
 * @param label the label to look for
 */
export const hasDriverErrorLabel = (
  error: unknown,
  label: MongoErrorLabel
): boolean => isDriverError(error) && error.hasErrorLabel(label)

/**
 * Why MongoDB refused a write
 */
export interface WriteRefusal {
  code?: number | string
  /**
   * The fields of the unique index that refused it, if one did
   */
  keyPattern?: Document
}

/**
 * Gets why MongoDB refused a write. An error that says the write couldn't be confirmed to its write concern, such as in time,
 * has a code for that, and says nothing about the write itself. It may have been made, or refused for another reason.
 * @param error what was thrown
 * @returns why the write was refused, or undefined if it was made but not confirmed, or the error isn't the driver's
 */
export const writeRefusalOf = (error: unknown): WriteRefusal | undefined => {
  if (!isDriverError(error)) {
    return undefined
  }
  const { result } = error as {
    result?: { writeConcernError?: object; writeErrors?: WriteRefusal[] }
  }
  return result?.writeConcernError ? result.writeErrors?.[0] : error
}

/**
 * Whether an error says that a write was made, but not confirmed to its write concern
 * @param error what was thrown
 */
export const isUnconfirmedWrite = (error: unknown): boolean =>
  isDriverError(error) && !writeRefusalOf(error)
