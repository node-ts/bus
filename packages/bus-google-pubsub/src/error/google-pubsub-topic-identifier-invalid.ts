/**
 * Thrown when a custom handler's `topicIdentifier`, or one to keep when pruning, isn't the name or path of a topic
 */
export class GooglePubSubTopicIdentifierInvalid extends Error {
  readonly help =
    "Give the topic's name, such as uploads, or its path if it's in another project, such as projects/other/topics/uploads. A name has 3 to 255 letters, digits and any of - _ . ~ + %, and starts with a letter."

  /**
   * @param topicIdentifier what it was given as
   */
  constructor(readonly topicIdentifier: string) {
    super(
      `${JSON.stringify(topicIdentifier)} isn't the name or path of a Pub/Sub topic`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
