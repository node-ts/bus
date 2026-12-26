/**
 * Thrown by `build()` when the constructor of a class handler or class workflow takes arguments but no container has
 * been given to resolve it, since the bus can only construct classes that take no arguments
 */
export class ContainerNotRegistered extends Error {
  readonly help: string

  /**
   * @param className Name of the class handler or workflow that can't be constructed without a container
   */
  constructor(readonly className: string) {
    super(
      `${className} has constructor arguments, but no container has been registered to resolve it`
    )
    this.help =
      `Call Bus.configure().withContainer(...) with an adapter to your IoC container that resolves ${className},` +
      ` give ${className} a constructor with no arguments, or use a function handler declared with handlerFor` +
      ` or a workflow declared with defineWorkflow, which get their dependencies from closures.` +
      ` Optional parameters (clock?: Clock) count as arguments, but parameters with a default value don't.`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
