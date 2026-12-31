import { AggregateChangedConcurrently } from '@node-ts/ddd'

// #region try-again
/** Runs a transaction again if someone else saved the aggregate in the meantime */
export const tryAgain = async <T>(
  transaction: () => Promise<T>,
  attempts = 3
): Promise<T> => {
  try {
    return await transaction()
  } catch (error) {
    if (attempts > 1 && error instanceof AggregateChangedConcurrently) {
      return tryAgain(transaction, attempts - 1)
    }
    throw error
  }
}
// #endregion try-again
