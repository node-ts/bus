const DEFAULT_HELP =
  "Sticky attributes and the correlation id are copied from the message being handled, so whoever sent it may have set them. Change or remove what's named in the error where it's set: by the sender of that message, in the options of this send, or in outgoing middleware. The message is refused however often it's sent, so to dead-letter the message being handled on its first failure, pass MessageNotSendable in the unrecoverable option of defaultRecoverability()."

/**
 * Thrown by a transport for a message its broker would refuse however often it's sent, such as one with an attribute
 * whose name or size the broker doesn't allow. When the transport checks the message in `Transport.assertSendable()`,
 * nothing is stored or sent. Outside a handler, `send()` and `publish()` reject with it.
 *
 * In a handler, they don't reject. The message being handled fails with it once every handler has finished, and the
 * recoverability policy decides whether it's retried. `bus.transaction()` rejects with it once its work has finished. The
 * default one retries it, since another instance may allow what this one refuses, such as while a higher limit is
 * rolled out. A stored message that fails with it when it's sent is kept and tried again later, and never pauses
 * sending.
 *
 * `Transport.returnMessage()` throws it when the broker would refuse the retry of a received message. The bus then
 * dead-letters that message, with the error it was to be retried for.
 *
 * It never holds the value of an attribute. Whoever sent the message being handled may have chosen it, and errors are
 * logged.
 * @example
 * Bus.configure().withRecoverability(
 *   defaultRecoverability({ unrecoverable: [MessageNotSendable] })
 * )
 */
export class MessageNotSendable extends Error {
  /**
   * @param messageName the `$name` of the message
   * @param transportName the name of the transport, such as `SqsTransport`
   * @param problem what the broker would refuse and why, which ends the error's message. Name the attribute, or give the
   * size and the limit. Leave values out, and quote and shorten names with `JSON.stringify(name.slice(0, 100))`. Leave out
   * the text of the broker's error too, which can quote a value: give its code, and set the error as the `cause`.
   * @param help how to fix it. By default, it explains where the attributes of a message come from.
   * @example
   * new MessageNotSendable(
   *   message.$name,
   *   'MyTransport',
   *   'its headers are 70000 bytes, and the most is 65536'
   * )
   */
  constructor(
    readonly messageName: string,
    readonly transportName: string,
    readonly problem: string,
    readonly help: string = DEFAULT_HELP
  ) {
    super(`${transportName} can't send ${messageName}: ${problem}`)

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
