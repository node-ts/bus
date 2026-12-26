/**
 * Thrown when an SQS message isn't wrapped in an SNS envelope, so there's no bus message in it to read. It wasn't sent
 * by a bus, or its SNS subscription has raw message delivery on.
 */
export class SnsEnvelopeMissing extends Error {
  readonly help: string

  constructor() {
    super(
      'SQS message has no SNS envelope: its body needs a "Message" field with the serialized message'
    )
    this.help =
      'Send messages with a bus, or publish them to an SNS topic the queue subscribes to, rather than straight to the queue. If the subscription has raw message delivery on, turn it off.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
