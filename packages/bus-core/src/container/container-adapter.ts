import { ClassConstructor } from '../util'
import { ContainerContext } from './container-context'

/**
 * An adapter so that resolvers can use a local DI/IoC container
 * to resolve class based handlers and workflows
 */
export interface ContainerAdapter {
  /**
   * Fetch a class instance from the container
   * @param type Type of the class to fetch an instance for
   * @param context The message being handled, its attributes and its delivery (`transportMessage`), so a container
   * can resolve differently for each message. Every class handler and workflow that handles one delivery is given
   * the same `transportMessage`, and a retry of the message a new one.
   * @returns the instance, or a promise of it
   * @example get(MessageHandler)
   */
  get<T>(type: ClassConstructor<T>, context?: ContainerContext): T | Promise<T>

  /**
   * Whether `get` can return an instance of a class. When the adapter has it, the bus calls it for every class
   * handler and class workflow in `initialize()`, which throws `ContainerRegistrationsMissing` listing those it
   * returns `false` for. Without it, a class that isn't registered only fails once a message arrives for it.
   *
   * It must return `true` for a class the container constructs without a registration, as tsyringe does, and
   * inversify with `autobind`. Leave it out if the container can't tell. It shouldn't construct the class, since
   * there's no message to resolve it for.
   * @param type Class of the handler or workflow to look for
   * @returns whether the class can be resolved, or a promise of it. If it throws or rejects, the class is listed as
   * one that can't be, with the error.
   * @example isRegistered: type => container.isBound(type)
   */
  isRegistered?(type: ClassConstructor<unknown>): boolean | Promise<boolean>
}
