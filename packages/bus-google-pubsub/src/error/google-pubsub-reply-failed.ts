/**
 * Thrown when Pub/Sub doesn't accept a reply. It doesn't say where the reply was going, and leaves out Pub/Sub's own error, since
 * that can: whoever sent the request chose the address.
 */
export class GooglePubSubReplyFailed extends Error {
  readonly help: string | undefined

  /**
   * @param status the name of Pub/Sub's status code, such as `PERMISSION_DENIED`
   * @param code the status code itself
   */
  constructor(
    readonly status: string,
    readonly code: number
  ) {
    super(`Pub/Sub didn't accept a reply: ${status}`)
    this.help =
      status === 'PERMISSION_DENIED'
        ? "Give the service's account roles/pubsub.publisher on the <queue>.queue topic of each service it replies to. `bus provision --permissions` doesn't print that role, as it can't know who sends requests."
        : undefined

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
