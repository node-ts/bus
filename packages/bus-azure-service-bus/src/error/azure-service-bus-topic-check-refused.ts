/**
 * Thrown by `bus.initialize()`, when the bus is configured with `withResourceVerification({ sentMessages: true })`, if
 * Service Bus doesn't allow the service to send to a topic. It isn't known then whether the topic exists.
 */
export class AzureServiceBusTopicCheckRefused extends Error {
  readonly help: string

  /**
   * @param topicNames the topics that Service Bus didn't allow the service to send to
   * @param missingTopicNames the topics that were checked and don't exist
   * @param options the error of Service Bus, as the `cause`
   */
  constructor(
    readonly topicNames: string[],
    readonly missingTopicNames: string[],
    options?: ErrorOptions
  ) {
    super(
      `Service Bus doesn't allow the service to send to ${topicNames.length === 1 ? 'this topic' : `these ${topicNames.length} topics`}: ${topicNames.join(', ')}${missingTopicNames.length ? `. ${missingTopicNames.length === 1 ? "This topic doesn't" : `These ${missingTopicNames.length} topics don't`} exist: ${missingTopicNames.join(', ')}` : ''}`,
      options
    )
    this.help = `Check the service's credentials. A topic that isn't provisioned can be refused too, since the service can't have a role on it. Run \`bus provision <module>\` from @node-ts/bus-cli with deploy credentials, and give the service the roles that --permissions prints. To start without this check, remove sentMessages from withResourceVerification().`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
