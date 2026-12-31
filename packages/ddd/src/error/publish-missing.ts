/**
 * Thrown by a repository without `publish` when it's given the context of a bus. The aggregate would be saved there, and
 * nobody would hear of its events, so nothing was done.
 */
export class PublishMissing extends Error {
  readonly help =
    "Add `publish` to defineRepository(), with what to publish for each event, or 'private' for one that nobody else should know about. Its store then takes the context too: see busStore(). Don't pass the transaction inside the context instead, since the events would still be lost. If this isn't a bus, pass the transaction itself, and not an object with a `publish()` method."

  /**
   * @param aggregateName the repository's name for the aggregate
   */
  constructor(readonly aggregateName: string) {
    super(
      `${aggregateName} can't be saved with the context of a bus, because its repository has no \`publish\` and its events would be lost`
    )
    Object.setPrototypeOf(this, new.target.prototype)
  }
}
