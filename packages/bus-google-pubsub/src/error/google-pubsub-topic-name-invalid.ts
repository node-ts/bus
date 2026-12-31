/**
 * Thrown when the `resolveTopicName` that `GooglePubSubTransport` was configured with returns a name it can't use
 */
export class GooglePubSubTopicNameInvalid extends Error {
  readonly help =
    "Return only the topic's name, without its project. It has 3 to 255 letters, digits and any of - _ . ~ + %, starts with a letter and not with goog, and doesn't end with .queue or .dlq, which are the names of queues and dead letter queues."

  /**
   * @param messageName the `$name` of the message
   * @param topicName what `resolveTopicName` returned
   */
  constructor(
    readonly messageName: string,
    readonly topicName: string
  ) {
    super(
      `resolveTopicName returned ${JSON.stringify(topicName)} for ${messageName}, which can't be the name of its topic`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
