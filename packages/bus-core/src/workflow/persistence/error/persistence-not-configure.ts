/**
 * Says that a bus has no persistence. The bus doesn't throw it, since it uses `InMemoryPersistence` by default.
 */
export class PersistenceNotConfigured extends Error {
  readonly help: string

  constructor() {
    super(`Persistence not configured`)
    this.help =
      'Ensure that Bus.configure().withPersistence() has been called prior to initialization'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
