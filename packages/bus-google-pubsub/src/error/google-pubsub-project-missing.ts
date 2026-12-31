/**
 * Thrown when nothing says which Google Cloud project the topics and subscriptions are in
 */
export class GooglePubSubProjectMissing extends Error {
  readonly help =
    "Set projectId in the configuration of GooglePubSubTransport, or the GOOGLE_CLOUD_PROJECT environment variable. Otherwise the project is that of the credentials, if they have one: a service account's do, and those of `gcloud auth application-default login` don't always. A dry run doesn't read the credentials. With the emulator (PUBSUB_EMULATOR_HOST), any name does."

  /**
   * @param options the error of Google's client, as the `cause`
   */
  constructor(options?: ErrorOptions) {
    super(
      "GooglePubSubTransport doesn't know which Google Cloud project to use",
      options
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
