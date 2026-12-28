/**
 * Thrown when a message is sent, published or replied with whose class has a static `NAME` that isn't its `$name`.
 * The bus sends a message under its `$name` and subscribes its handlers to `NAME`, so they would never receive it.
 */
export class MessageNameMismatch extends Error {
  readonly help: string

  /**
   * @param messageType the class of the message
   * @param declaredName the static `NAME` of the class
   * @param messageName the `$name` of the message
   */
  constructor(
    readonly messageType: { name: string },
    readonly declaredName: string,
    readonly messageName: string
  ) {
    const name = messageType.name || 'The message class'
    super(
      `${name} has the static NAME "${declaredName}" but its $name is "${messageName}", so handlers registered for it would never receive it`
    )
    this.help =
      `Set $name from the static NAME (\`$name = ${name}.NAME\`). If other services already use "${messageName}",` +
      ' change NAME to it too.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
