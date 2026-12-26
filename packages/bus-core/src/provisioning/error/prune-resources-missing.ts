/**
 * Thrown by a transport's `prune()`, before anything is removed, when its queue isn't subscribed or bound to a topic
 * or exchange the bus handles, or to one it was told to keep. The configuration then doesn't match what's on the
 * broker, so what looks orphaned may be what the running service receives through.
 */
export class PruneResourcesMissing extends Error {
  readonly help =
    'Nothing was removed. Check that the bus is configured exactly as the running service is, with the same environment variables, account, region and names, then run `bus provision` with this version before pruning it. If a missing one was given with `keep` (--keep), correct its name, or leave it out if the queue is no longer subscribed or bound to it. To prune anyway, pass `allowMissing: true` to bus.prune(), or --allow-missing to `bus prune`.'

  /**
   * @param adapterName the class name of the transport, e.g. `SqsTransport`
   * @param missingResources describes each missing subscription or binding, by type and name
   */
  constructor(
    readonly adapterName: string,
    readonly missingResources: string[]
  ) {
    super(
      `${adapterName} can't be pruned, since its queue is missing ${missingResources.length === 1 ? 'a subscription or binding' : 'subscriptions or bindings'} the bus needs: ${missingResources.join(', ')}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
