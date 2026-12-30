/**
 * Thrown by `bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()` when the transport of the
 * bus can't read its dead letters
 */
export class DeadLettersNotSupported extends Error {
  readonly help: string

  /**
   * @param transportName the class name of the bus' transport, such as `MyTransport`
   */
  constructor(readonly transportName: string) {
    super(`${transportName} can't list or replay dead letters`)
    this.help = `If ${transportName} comes from a package, update that, since an older version can't do it either. For Azure Service Bus, use the script at https://node-ts.github.io/bus/guide/dead-letters#azure-service-bus. In a transport of your own, implement readDeadLetters(), replayDeadLetter() and removeDeadLetter().`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
