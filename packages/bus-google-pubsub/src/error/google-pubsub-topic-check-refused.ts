/**
 * Thrown by `bus.initialize()`, when the bus is configured with `withResourceVerification({ sentMessages: true })`, if
 * Pub/Sub doesn't allow the service to look at a topic. It isn't known then whether the topic exists.
 */
export class GooglePubSubTopicCheckRefused extends Error {
  readonly help =
    "Check the service's credentials, and give it roles/pubsub.viewer on the topics, which `bus provision <module> --permissions` prints with the other roles. A topic that doesn't exist can be refused too, so run `bus provision <module>` from @node-ts/bus-cli with deploy credentials first. To start without this check, remove sentMessages from withResourceVerification()."

  /**
   * @param topicNames the topics that Pub/Sub didn't allow the service to look at
   * @param missingTopicNames the topics that were checked and don't exist
   * @param options the error of Pub/Sub, as the `cause`
   */
  constructor(
    readonly topicNames: string[],
    readonly missingTopicNames: string[],
    options?: ErrorOptions
  ) {
    super(
      `Pub/Sub doesn't allow the service to check ${topicNames.length === 1 ? 'this topic' : `these ${topicNames.length} topics`}: ${topicNames.join(', ')}${missingTopicNames.length ? `. ${missingTopicNames.length === 1 ? "This topic doesn't" : `These ${missingTopicNames.length} topics don't`} exist: ${missingTopicNames.join(', ')}` : ''}`,
      options
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
