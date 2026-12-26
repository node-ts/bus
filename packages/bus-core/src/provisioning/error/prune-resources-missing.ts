/**
 * Thrown by a transport's `prune()`, before anything is removed, when its queue isn't subscribed or bound to a topic
 * or exchange the bus handles, or to one it was told to keep. The configuration then doesn't match what's on the
 * broker, so what looks orphaned may be what the running service receives through.
 */
export class PruneResourcesMissing extends Error {
  readonly help =
    "Nothing was removed. Check that the bus is configured exactly as the running service is, with the same environment variables, account, region and names, then run `bus provision` with this version before pruning it. If one couldn't be checked, allow the credentials to read its subscriptions. To prune even though something the bus needs is missing, pass `allowMissing: true` to bus.prune(), or --allow-missing to `bus prune`. That doesn't cover one given with `keep` (--keep): correct its name, or leave it out if the queue is no longer subscribed or bound to it."

  /**
   * @param adapterName the class name of the transport, e.g. `SqsTransport`
   * @param missingResources describes each missing subscription, binding or queue, by type and name
   */
  constructor(
    readonly adapterName: string,
    readonly missingResources: string[]
  ) {
    super(
      `${adapterName} can't be pruned, since ${missingResources.length === 1 ? 'this is' : 'these are'} missing: ${missingResources.join(', ')}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
