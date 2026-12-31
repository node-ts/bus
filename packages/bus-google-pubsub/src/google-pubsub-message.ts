import type { protos } from '@google-cloud/pubsub'
import { joinAttributes, NativeAttributes } from './message-attributes'

/**
 * A message as it was received from Pub/Sub. It's the `raw` of a transport message.
 */
export interface GooglePubSubMessage {
  /**
   * The subscription it came through, such as `projects/shop/subscriptions/billing.queue`
   */
  readonly subscription: string

  /**
   * What identifies this delivery to Pub/Sub
   */
  readonly ackId: string

  /**
   * Pub/Sub's id of the message. A retry is a copy, with another one.
   */
  readonly id: string

  readonly data: Buffer

  /**
   * The attributes of the message, with the headers set by outgoing middleware. A value that was split to fit in Pub/Sub's
   * 1,024 bytes is whole again.
   */
  readonly attributes: NativeAttributes

  /**
   * When Pub/Sub got the message
   */
  readonly publishedAt: Date

  /**
   * How many times Pub/Sub has delivered it, about, with this one. It's 0 if it doesn't count.
   */
  readonly deliveryAttempt: number
}

/**
 * Reads what a poll returned
 */
export const toGooglePubSubMessage = (
  subscription: string,
  { ackId, message, deliveryAttempt }: protos.google.pubsub.v1.IReceivedMessage
): GooglePubSubMessage => {
  const { seconds, nanos } = message?.publishTime ?? {}
  return {
    subscription,
    ackId: ackId!,
    id: message?.messageId ?? '',
    data: Buffer.from((message?.data as Uint8Array | undefined) ?? []),
    attributes: joinAttributes(message?.attributes ?? {}),
    publishedAt: new Date(
      Number(seconds ?? 0) * 1_000 + Math.floor((nanos ?? 0) / 1e6)
    ),
    deliveryAttempt: deliveryAttempt ?? 0
  }
}
