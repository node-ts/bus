/**
 * What a request to Pub/Sub rejects with if the bus is disposed before it's answered, or was before it's made
 */
export class GooglePubSubTransportDisposed extends Error {
  constructor() {
    super('The Pub/Sub transport was disposed')

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
