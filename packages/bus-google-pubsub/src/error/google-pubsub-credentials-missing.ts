/**
 * Thrown by `bus.initialize()`, `bus.provision()` or `bus.prune()` when Google's client finds no credentials to use
 */
export class GooglePubSubCredentialsMissing extends Error {
  readonly help =
    'On a computer of your own, run `gcloud auth application-default login`. On Google Cloud, attach a service account to what runs the service. Elsewhere, set GOOGLE_APPLICATION_CREDENTIALS to a credentials file, or pass GooglePubSubTransport a PubSub client with credentials. To use the emulator, set PUBSUB_EMULATOR_HOST, such as to localhost:8085.'

  /**
   * @param options the error of Google's client, as the `cause`
   */
  constructor(options?: ErrorOptions) {
    super(
      "GooglePubSubTransport can't connect, because Google's client found no credentials",
      options
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
