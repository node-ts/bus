/**
 * Thrown when the return address of the message being replied to isn't one the transport sends to, such as a URL on
 * a host that isn't the broker's. When the transport implements `Transport.resolveReturnAddress()`, nothing is sent, and
 * the message being handled fails with it once every handler has finished. `ctx.reply()` only rejects with it in incoming
 * middleware.
 *
 * Retrying can't fix it, so the default recoverability policy dead-letters the message being handled. A stored reply
 * that fails with it when it's sent is kept, and never pauses sending.
 *
 * It doesn't hold the address. Whoever sent the message chose it, so it could contain credentials or forged log
 * lines, or be very long. Read it from the `replyTo` attribute of the dead-lettered message, or the `destination` of
 * the stored reply. For an address the transport does send to but where there's no queue, throw `EndpointNotFound`.
 */
export class ReturnAddressInvalid extends Error {
  /**
   * @param transportName the name of the transport, such as `SqsTransport`
   * @param help which addresses the transport sends to, and what to check. Leave the address itself out.
   */
  constructor(
    readonly transportName: string,
    readonly help: string
  ) {
    super(
      `${transportName} can't send a reply, because the return address (replyTo attribute) of the message being replied to isn't an address it sends to`
    )

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
