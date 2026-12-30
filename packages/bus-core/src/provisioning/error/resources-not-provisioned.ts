/**
 * Thrown when resources the bus needs, such as a queue, topic or table, don't exist: usually by `bus.initialize()`, and
 * by a send when the message's topic or exchange doesn't. The bus doesn't create them at runtime unless it's configured
 * with `withAutoProvision()`.
 */
export class ResourcesNotProvisioned extends Error {
  readonly help: string

  /**
   * @param adapterName the class name of the transport or persistence, such as `SqsTransport`
   * @param missingResources a description of each resource that doesn't exist
   * @param messageName the `$name` of the message that couldn't be sent without them, when it's thrown by a send
   * @param options the broker's error, as the `cause`
   */
  constructor(
    readonly adapterName: string,
    readonly missingResources: string[],
    readonly messageName?: string,
    options?: ErrorOptions
  ) {
    super(
      `${adapterName} can't ${messageName === undefined ? 'be used' : `send ${messageName}`}, because ${missingResources.length === 1 ? "this resource doesn't" : `these ${missingResources.length} resources don't`} exist: ${missingResources.join(', ')}`,
      options
    )
    this.help =
      messageName === undefined
        ? `Provision them before the service starts by running \`bus provision <module>\` from @node-ts/bus-cli (or calling bus.provision()) with deploy credentials. For local development and tests, configure the bus with withAutoProvision() to create them when it initializes. If they're created by other tooling and the service can't be given permission to describe them, turn this check off with withResourceVerification(false).`
        : `Add ${messageName} to withSentMessages() where the bus is configured, unless the bus handles it or has message types for it, since the bus can't see what its handlers send. Then run \`bus provision <module>\` from @node-ts/bus-cli (or call bus.provision()) with deploy credentials, and give the service the permissions that --permissions prints. For local development and tests, configure the bus with withAutoProvision() instead.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
