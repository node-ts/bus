import type { MongoError, MongoErrorLabel } from 'mongodb'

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
