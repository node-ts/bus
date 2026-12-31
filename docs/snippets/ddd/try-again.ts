import { AggregateChangedConcurrently } from '@node-ts/ddd'

// #region try-again
const MAX_ATTEMPTS = 3

/** Runs a transaction again if someone else saved the aggregate in the meantime */
export const tryAgain = async <T>(
  transaction: () => Promise<T>
): Promise<T> => {
  for (let attempt = 1; ; attempt++) {
    try {
      return await transaction()
    } catch (error) {
      if (
        attempt === MAX_ATTEMPTS ||
        !(error instanceof AggregateChangedConcurrently)
      ) {
        throw error
      }
    }
  }
}
// #endregion try-again
