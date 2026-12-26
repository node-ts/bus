import { Message, MessageDeclaration } from '@node-ts/bus-messages'
import { LoggerFactory } from '../logger'
import { ClassConstructor } from '../util'
import {
  HandlerAlreadyRegistered,
  HandlerNotRegistered,
  MessageNameInherited,
  MessageNameMissing
} from './error'
import {
  Handler,
  HandlerDefinition,
  isClassHandler,
  MessageBase
} from './handler'
import {
  CustomResolver,
  HandlerRegistrations,
  HandlerRegistry,
  HandlerResolver,
  MessageName
} from './handler-registry'

// Has no prototype, so a message named "constructor" or "toString" isn't mistaken for one with handlers
const createRegistrations = (): HandlerRegistrations =>
  Object.create(null) as HandlerRegistrations

export class DefaultHandlerRegistry implements HandlerRegistry {
  private registry = createRegistrations()
  // Messages with no name are counted as one, under undefined
  private unhandledMessages = new Set<MessageName | undefined>()
  private handlerResolvers: HandlerResolver[] = []

  registerCustom<TMessage>(
    handler: HandlerDefinition<TMessage>,
    customResolver: CustomResolver<TMessage>
  ): void {
    this.handlerResolvers.push({
      handler,
      messageType: undefined,
      resolver: customResolver.resolveWith,
      topicIdentifier: customResolver.topicIdentifier
    })
  }

  register<TMessage extends Message>(
    messageType: MessageDeclaration<TMessage>,
    handler: HandlerDefinition<TMessage>
  ): void {
    // undefined at runtime when a circular import hasn't finished loading the message's module
    if ((messageType as unknown) === undefined || messageType === null) {
      throw new MessageNameMissing(messageType)
    }
    // Read from the class or definition, so a constructor with required arguments or side effects isn't run
    const messageName: unknown = messageType.NAME
    if (typeof messageName !== 'string' || !messageName) {
      throw new MessageNameMissing(messageType)
    }
    // A subclass without its own NAME would be routed by its parent's name, so its own messages would never arrive
    const isClass = messageType.prototype !== undefined
    if (isClass && !Object.hasOwn(messageType, 'NAME')) {
      throw new MessageNameInherited(messageType, messageName)
    }

    if (!this.registry[messageName]) {
      // Register that the message will have subscriptions
      this.registry[messageName] = {
        messageType,
        handlers: []
      }
    }

    const handlerNameAlreadyRegistered = this.registry[
      messageName
    ].handlers.some(registeredHandler => registeredHandler === handler)

    if (handlerNameAlreadyRegistered) {
      throw new HandlerAlreadyRegistered(handler.name)
    }

    this.registry[messageName].handlers.push(handler)
  }

  get<MessageType extends MessageBase>(
    loggerFactory: LoggerFactory,
    message: MessageBase
  ): HandlerDefinition<MessageType>[] {
    const logger = loggerFactory('@node-ts/bus-core:handler-registry')
    logger.debug('Getting handlers for message', { msg: message })
    const customHandlers = this.resolveCustomHandlers(message)

    const messageName = '$name' in message ? message.$name : undefined

    const noHandlersForMessage =
      !customHandlers.length &&
      (!messageName || !(messageName in this.registry))
    if (noHandlersForMessage) {
      if (!this.unhandledMessages.has(messageName)) {
        this.unhandledMessages.add(messageName)
        logger.warn(`No handlers were registered for message`, {
          messageName,
          help: new HandlerNotRegistered(messageName).help
        })
      }

      logger.debug('No handlers found for message', { msg: message })
      return []
    }

    const messageHandlers =
      messageName && this.registry[messageName]
        ? this.registry[messageName].handlers
        : []

    logger.debug('Found handlers for message', {
      msg: message,
      numMessageHandlers: messageHandlers.length,
      numCustomHandlers: customHandlers.length
    })
    const result = [...messageHandlers, ...customHandlers]
    return result as HandlerDefinition<MessageType>[]
  }

  getMessageNames(): string[] {
    return Object.keys(this.registry)
  }

  getMessageConstructor<T extends Message>(
    messageName: string
  ): ClassConstructor<T> | undefined {
    if (!(messageName in this.registry)) {
      return undefined
    }
    const messageType = this.registry[messageName].messageType
    // A definition from defineCommand or defineEvent is an arrow function with no prototype. Its messages are plain objects.
    return (messageType.prototype === undefined
      ? Object
      : messageType) as unknown as ClassConstructor<T>
  }

  getExternallyManagedTopicIdentifiers(): string[] {
    return this.handlerResolvers
      .map(resolver => resolver.topicIdentifier)
      .filter(topicArn => !!topicArn) as string[]
  }

  getResolvers(): HandlerResolver[] {
    return this.handlerResolvers
  }

  reset(): void {
    this.registry = createRegistrations()
    this.handlerResolvers = []
  }

  getClassHandlers(): Handler[] {
    const customHandlers = this.handlerResolvers
      .map(handlerResolver => handlerResolver.handler)
      .filter(isClassHandler) as unknown as Handler[]

    const regularHandlers = Object.values(this.registry)
      .map(h => h.handlers)
      .flat()
      .filter(isClassHandler) as unknown as Handler[]

    return [...customHandlers, ...regularHandlers]
  }

  /**
   * Returns a list of handlers that have been matched via custom resolvers for a message
   * @param message A message that has been fetched from the bus. Note that this may or may not
   * adhere to @node-ts/bus-messages/Message contracts, and could be any externally generated message.
   */
  private resolveCustomHandlers<MessageType extends MessageBase>(
    message: object
  ): HandlerDefinition<MessageType>[] {
    return this.handlerResolvers
      .filter(handlerResolver => handlerResolver.resolver(message))
      .map(
        handlerResolver => handlerResolver.handler
      ) as HandlerDefinition<MessageType>[]
  }
}
