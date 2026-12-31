/**
 * Thrown by `build()` when the transport lacks methods that every transport must have, such as a custom one, or one made for
 * an older version of `@node-ts/bus-core`
 */
export class TransportMethodsMissing extends Error {
  readonly help: string

  /**
   * @param transportName the class name of the transport, such as `MyTransport`
   * @param methodNames the methods it lacks, such as `sendToAddress`
   */
  constructor(
    readonly transportName: string,
    readonly methodNames: string[]
  ) {
    const methods = methodNames.map(name => `${name}()`).join(' and ')
    super(
      `${transportName} can't be used as a transport, because it has no ${methods}`
    )
    this.help = `If ${transportName} comes from a package, update that. If it's your own, implement ${methods}, as https://node-ts.github.io/bus/transports/custom describes.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
