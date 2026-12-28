/**
 * Thrown by a send to a queue in another region that the transport hadn't made its request for yet when the bus was
 * disposed. The message wasn't sent.
 */
export class SqsTransportDisposed extends Error {
  readonly help: string

  constructor() {
    super('The SQS transport has been disposed, so it did not send the message')
    this.help = 'Await what you send before you call bus.dispose().'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
