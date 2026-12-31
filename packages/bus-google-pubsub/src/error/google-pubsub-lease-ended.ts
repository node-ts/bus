import { Milliseconds } from '@node-ts/bus-core'

/**
 * Thrown when a message can't be retried or dead-lettered, because Pub/Sub no longer holds it for this process. It has delivered
 * it again, or is about to, so a copy would make two messages of it. That delivery counts as abandoned.
 */
export class GooglePubSubLeaseEnded extends Error {
  readonly help =
    'Its handler took longer than withMaxLeaseRenewal() allows, or kept the process too busy to renew the message. Allow it more time, or have the handler stop when ctx.signal is aborted.'

  /**
   * @param messageName the `$name` of the message
   * @param messageId the message's own id, if it has one
   * @param leaseMs how long Pub/Sub holds a message for
   */
  constructor(
    readonly messageName: string,
    readonly messageId: string | undefined,
    readonly leaseMs: Milliseconds
  ) {
    super(
      `${messageName} was held for longer than its lease, so Pub/Sub delivers it again. It wasn't copied.`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
