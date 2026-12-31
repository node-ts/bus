/**
 * Thrown when dead letters are listed, replayed or removed and their subscription has a dead letter policy of its own.
 * Looking at a message counts as a delivery, so Pub/Sub would move it somewhere else after a few looks.
 */
export class GooglePubSubDeadLetterQueueUnsafe extends Error {
  readonly help =
    'Remove the dead letter policy of that subscription, such as with `gcloud pubsub subscriptions update <subscription> --clear-dead-letter-policy`. No message was read.'

  /**
   * @param subscriptionName the subscription of the dead letter queue
   */
  constructor(readonly subscriptionName: string) {
    super(
      `The dead letters in ${subscriptionName} can't be read safely, because it has a dead letter policy itself`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
