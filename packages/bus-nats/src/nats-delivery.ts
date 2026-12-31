/**
 * What the subject that settles a message says of its delivery
 */
export interface NatsDelivery {
  stream: string
  consumer: string
  /**
   * How many times it has been delivered, with this one
   */
  deliveryCount: number
  /**
   * The message's sequence in its stream, and when it was stored, in nanoseconds. As text, since the time is too large for a
   * number.
   */
  sequence: string
  storedAt: string
}

/**
 * Reads the subject that settles a message, which is one of these. NATS 2.16 adds the domain and the account, and may add
 * more at the end.
 *
 *     $JS.ACK.<stream>.<consumer>.<deliveries>.<stream sequence>.<consumer sequence>.<time>.<pending>
 *     $JS.ACK.<domain>.<account>.<stream>.<consumer>.<deliveries>.<stream sequence>.<consumer sequence>.<time>.<pending>.<…>
 * @returns `undefined` for a message that isn't from a consumer
 */
export const readDelivery = (
  ackSubject: string | undefined
): NatsDelivery | undefined => {
  const tokens = ackSubject?.split('.') ?? []
  if (tokens[0] !== '$JS' || tokens[1] !== 'ACK' || tokens.length < 9) {
    return undefined
  }
  const [stream, consumer, deliveries, sequence, , storedAt] = tokens.slice(
    tokens.length === 9 ? 2 : 4
  )
  const deliveryCount = Number(deliveries)
  return storedAt && Number.isSafeInteger(deliveryCount)
    ? { stream, consumer, deliveryCount, sequence, storedAt }
    : undefined
}
