/**
 * Thrown when the bus receives a message that none of its handlers, workflows or custom handlers handle, so the bus'
 * recoverability policy retries it, then moves it to the dead letter queue. It's thrown before any handler runs, so a
 * policy gets it as it is, not inside a `HandlerDispatchRejected`. Discard such messages with
 * `Bus.configure().withUnhandledMessages()`.
 */
export class HandlerNotRegistered extends Error {
  readonly help: string

  /**
   * @param messageName the `$name` of the message, or `undefined` if it doesn't have one, such as a message from
   * another system that no custom handler's resolver matched
   */
  constructor(readonly messageName: string | undefined) {
    super(
      messageName
        ? `No handler is registered for message ${messageName}`
        : 'No handler is registered for a message that has no $name'
    )
    this.help =
      "Unless withUnhandledMessages() discards it, the message goes to the bus' recoverability policy. The default" +
      ' one retries it, so another instance that has the handler can take it, then moves it to the dead letter queue.' +
      ' Register a handler with withHandler(), withWorkflow() or withCustomHandler(), remove the' +
      " queue's subscription to the message, or discard it with withUnhandledMessages({ discard })."

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
