/**
 * Thrown by what the transport was still doing, such as settling a message, when it was disposed and its time to close
 * was up, and by what it's asked to do later. It may still have been carried out.
 */
export class AzureServiceBusTransportDisposed extends Error {
  readonly help: string

  constructor() {
    super('The Azure Service Bus transport has been disposed')
    this.help = `The bus closes the connection once Service Bus has had time to answer, or didn't. A message that wasn't settled by then is delivered again once its lock expires, so its handler may run twice. If you sent this message after calling bus.dispose(), send it before.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
