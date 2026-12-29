import { inspect } from '../util/node-builtins'

/**
 * Describes what `isRegistered()` threw. `String()` throws for some values, such as an object with no prototype.
 */
const describeThrown = (thrown: unknown): string => {
  if (thrown instanceof Error) {
    return thrown.message
  }
  return typeof thrown === 'string' ? thrown : inspect(thrown)
}

/**
 * Thrown by `initialize()` when the container given to `withContainer()` can't resolve every class handler and
 * class workflow of the bus, according to its adapter's `isRegistered()`
 */
export class ContainerRegistrationsMissing extends Error {
  readonly help: string
  /**
   * The name of each class handler and workflow the container can't resolve
   */
  readonly classNames: string[]

  /**
   * @param missing the class handlers and workflows the container can't resolve, each with what `isRegistered()`
   * threw for it, if it did. The first of those errors is the `cause`.
   */
  constructor(missing: { className: string; error?: unknown }[]) {
    const described = missing.map(({ className, error }) =>
      error === undefined
        ? className
        : `${className} (isRegistered() threw: ${describeThrown(error)})`
    )
    super(
      `The container can't resolve these class handlers and workflows of the bus: ${described.join(', ')}`,
      { cause: missing.find(({ error }) => error !== undefined)?.error }
    )
    this.classNames = missing.map(({ className }) => className)
    this.help =
      `Register each of them with your container, such as with container.bind(${this.classNames[0]}).toSelf() in` +
      ` inversify, or in the providers of a module in NestJS. If the container can construct them without being` +
      ` registered, leave isRegistered() out of the adapter given to .withContainer(...), or return true for them.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
