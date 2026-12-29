/**
 * Thrown when a message that a handler received is sent, published or replied with, and it's declared with a schema.
 * What a handler gets is the output of the schema, and messages are sent as its input, so the receiver would apply the
 * schema twice.
 */
export class ReceivedMessageNotSendable extends Error {
  readonly help =
    "Create a new message with the definition, from the fields as the schema takes them, such as an ISO string where it returns a Date. To have this one delivered again, throw or call the handler context's returnMessage()."

  /**
   * @param messageName the `$name` of the message
   */
  constructor(readonly messageName: string) {
    super(
      `${messageName} can't be sent as it was received, since its schema has already been applied. Create a new one with its definition.`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
