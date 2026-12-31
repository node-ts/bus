/**
 * The method of a store that returned something it shouldn't
 */
export type StoreMethod = 'load' | 'insert' | 'update'

const SAVED_HELP =
  'Return whether a row was saved, such as `rowCount === 1`, and not what the driver returned. storeChecks() finds this and other mistakes in a store.'

const RESULTS: Record<StoreMethod, { expected: string; help: string }> = {
  load: {
    expected: 'a version that is a whole number',
    help: 'Return the version as a number. `pg` returns a bigint column as text, so make it an integer or convert it with Number(). If the version is null, as in a table from before it had one, set it to 1 in every row. storeChecks() finds this and other mistakes in a store.'
  },
  insert: { expected: 'true or false', help: SAVED_HELP },
  update: { expected: 'true or false', help: SAVED_HELP }
}

/**
 * Thrown by a repository when its store returned something that `AggregateStore` doesn't allow, so nobody can tell whether
 * the aggregate was saved. Nothing was published, and what was saved is rolled back.
 */
export class StoreResultInvalid extends Error {
  readonly help: string

  /**
   * @param aggregateName the repository's name for the aggregate
   * @param method the method of the store that returned it
   */
  constructor(
    readonly aggregateName: string,
    readonly method: StoreMethod
  ) {
    super(
      `${method}() of the store of ${aggregateName} didn't return ${RESULTS[method].expected}`
    )
    this.help = RESULTS[method].help
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
