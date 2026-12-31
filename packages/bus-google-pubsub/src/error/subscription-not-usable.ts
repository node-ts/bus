/**
 * Thrown by `bus.provision()`, or `bus.initialize()` with `withAutoProvision()`, when a subscription with the name the bus
 * needs exists, and has a setting that Pub/Sub can't change
 */
export class SubscriptionNotUsable extends Error {
  readonly help =
    'Delete the subscription, such as with `gcloud pubsub subscriptions delete`, and provision again. That loses the messages in it that no service has handled yet, so let the service finish them first, if it still receives them.'

  /**
   * @param subscriptionName the subscription
   * @param problem what's wrong with it, such as `it has a filter`
   */
  constructor(
    readonly subscriptionName: string,
    readonly problem: string
  ) {
    super(
      `GooglePubSubTransport can't use the subscription ${subscriptionName}, because ${problem}`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
