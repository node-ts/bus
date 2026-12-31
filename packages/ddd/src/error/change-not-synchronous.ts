/**
 * Thrown by a repository's `change()` when the function it was given returns a promise. What it does after its first
 * `await` would come after the aggregate is saved, so nothing was saved or published.
 */
export class ChangeNotSynchronous extends Error {
  readonly help =
    'Fetch what the change needs before calling change(), and pass it in: `const price = await getPrice(sku)`, then `change(tx, id, order => order.addLine({ sku, price }))`.'

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(
      `The function that changes ${aggregateName} returned a promise, so the change wasn't saved`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
