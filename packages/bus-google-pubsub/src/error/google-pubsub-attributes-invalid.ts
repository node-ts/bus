/**
 * What a message is dead-lettered with when its bus attributes can't be read
 */
export class GooglePubSubAttributesInvalid extends Error {
  /**
   * @param attributeName the Pub/Sub attribute that can't be read. Its value isn't given, since the sender chose it.
   */
  constructor(readonly attributeName: string) {
    super(
      `The Pub/Sub attribute "${attributeName}" of the message isn't a JSON object`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
