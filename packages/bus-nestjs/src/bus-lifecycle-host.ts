import {
  Logger,
  OnApplicationBootstrap,
  OnApplicationShutdown,
  OnModuleDestroy,
  OnModuleInit,
  Scope
} from '@nestjs/common'
import { DiscoveryService, ModuleRef } from '@nestjs/core'
import {
  BusConfiguration,
  BusConfigurationWithMessageTypes,
  BusInstance,
  BusState,
  ClassConstructor,
  Handler,
  HandlerAlreadyRegistered,
  isClassHandler,
  serializeError,
  WorkflowNameAlreadyRegistered
} from '@node-ts/bus-core'
import {
  BUS_HANDLER_METADATA,
  BUS_WORKFLOW_METADATA
} from './bus-discovery-metadata'
import {
  BusFeature,
  BusFeatureHandler,
  BusFeatureWorkflow
} from './bus-feature'
import {
  BUS_FEATURE_TOKEN_PREFIX,
  BusFeatureRegistration
} from './bus-feature-registration'
import { BusLifecycle } from './bus-module-options'
import { BusRegistrationOptions } from './bus-registration-options'
import { createLazyBus } from './create-lazy-bus'
import {
  BusAlreadyRegistered,
  BusCoreVersionNotSupported,
  BusFeatureNotStatic,
  BusNotRegistered
} from './error'
import { DEFAULT_BUS_NAME } from './get-bus-token'
import { nestContainer } from './nest-container'
import { providerScope } from './provider-scope'

type ProviderWrapper = ReturnType<DiscoveryService['getProviders']>[number]

/**
 * What registers handlers or workflows with one bus
 */
interface BusRegistrations {
  handlers: Set<BusFeatureHandler>
  workflows: Set<BusFeatureWorkflow>
  /**
   * Decorated classes that discovery by metadata missed, found by their providers' tokens
   */
  fromTokens: Map<ClassConstructor<never>, keyof BusFeature>
  /**
   * Whether any of them was registered with `generatedTypes`
   */
  needsMessageTypes: boolean
  /**
   * What registered them, for errors
   */
  registeredBy: Set<string>
}

const DECORATORS = [
  {
    decorator: BUS_HANDLER_METADATA,
    kind: 'handlers',
    decoratorName: '@BusHandler()'
  },
  {
    decorator: BUS_WORKFLOW_METADATA,
    kind: 'workflows',
    decoratorName: '@BusWorkflow()'
  }
] as const

/**
 * Whether a class itself has `@BusHandler()` or `@BusWorkflow()`, rather than one it extends
 */
const isDecorated = (type: ClassConstructor<never>): boolean =>
  DECORATORS.some(({ decorator }) =>
    Reflect.hasOwnMetadata(decorator.KEY, type)
  )

/**
 * Gets the class of a decorated provider. A factory or value provider's metatype isn't the class, so it's read from
 * the instance, as Nest's `DiscoveryService` does.
 */
const classOf = (
  wrapper: ProviderWrapper
): ClassConstructor<never> | undefined => {
  const instance: unknown = wrapper.instance
  const type: unknown =
    !wrapper.metatype || wrapper.inject
      ? (instance as object | undefined)?.constructor
      : wrapper.metatype
  return typeof type === 'function'
    ? (type as ClassConstructor<never>)
    : undefined
}

/**
 * The class of a provider's instance, if it has one
 */
const instanceClassOf = (wrapper: ProviderWrapper): unknown => {
  try {
    return (wrapper.instance as object | null | undefined)?.constructor
  } catch {
    // Such as a proxy for something that isn't ready. Looking for handlers mustn't stop the application starting.
    return undefined
  }
}

/**
 * Builds one bus `BusModule` registers, and runs its lifecycle from Nest's lifecycle hooks:
 * - `onModuleInit`: finds the handlers and workflows registered with it, and builds it
 * - `onApplicationBootstrap`: initializes it, and starts it if it reads from its transport
 * - `onModuleDestroy`: stops it, so it takes no more messages and finishes those it's handling
 * - `onApplicationShutdown`: disposes it
 *
 * `BusModule` is global, and Nest calls each shutdown hook of global modules after that hook of every module that
 * isn't. So the bus stops after the `onModuleDestroy` of every module that isn't global, and before any module's
 * `beforeApplicationShutdown` and `onApplicationShutdown`, and is disposed after the `onApplicationShutdown` of every
 * module that isn't global. Until it stops, it keeps handling messages and taking new ones. Providers its handlers
 * use should release their resources in `beforeApplicationShutdown` or `onApplicationShutdown`, not
 * `onModuleDestroy`.
 *
 * In an application made by `createBusForProvisioning()`, it only builds the bus.
 */
export class BusLifecycleHost
  implements
    OnModuleInit,
    OnApplicationBootstrap,
    OnModuleDestroy,
    OnApplicationShutdown
{
  /**
   * What's provided as the bus. It passes everything on to the bus once it's built.
   */
  readonly bus: BusInstance
  private builtBus: BusInstance | undefined
  private disposed = false
  /**
   * The classes registered by their providers' tokens, to name if the bus fails to start
   */
  private readonly registeredFromTokens: string[] = []
  private readonly logger = new Logger('@node-ts/bus-nestjs:bus-lifecycle-host')

  /**
   * @param name the bus' name
   * @param configuration the bus' configuration, from `configure` or `useFactory`
   * @param lifecycle whether to initialize and start the bus when the application bootstraps
   * @param provisioning whether the application was made by `createBusForProvisioning()`
   * @param discovery finds the handlers, workflows and buses in the application
   * @param moduleRef resolves class handlers and workflows
   */
  constructor(
    readonly name: string,
    private readonly configuration: BusConfiguration,
    private readonly lifecycle: BusLifecycle,
    private readonly provisioning: boolean,
    private readonly discovery: DiscoveryService,
    private readonly moduleRef: ModuleRef
  ) {
    this.bus = createLazyBus(name, () => this.builtBus)
  }

  /**
   * Builds the bus with the handlers and workflows registered with it. It warns about a decorated class it can't
   * register.
   * @throws BusAlreadyRegistered if another `BusModule.forRoot()` registers a bus with the same name
   * @throws BusNotRegistered if handlers or workflows are registered with a bus that isn't
   * @throws BusFeatureNotStatic if a `forFeatureAsync()` factory injects a request-scoped or transient provider
   * @throws BusClassNotProvided if a class handler or workflow isn't a provider
   * @throws HandlerNotRecognized or another error from bus-core if the bus rejects a handler or workflow
   * @throws BusCoreVersionNotSupported if the installed @node-ts/bus-core is too old
   */
  onModuleInit(): void {
    const registrations = this.findRegistrations()
    const own = registrations.get(this.name)
    // Each was checked by the compiler where it was declared, unless it needs message types. Asking for them here keeps
    // any the bus has, and makes it fail to start if they're missing.
    const configuration = own?.needsMessageTypes
      ? this.configuration.withMessageTypes()
      : (this.configuration as BusConfigurationWithMessageTypes)

    const classes: ClassConstructor<unknown>[] = []
    for (const handler of own?.handlers ?? []) {
      if (typeof handler === 'function') {
        configuration.withHandler(handler)
        classes.push(handler)
      } else {
        configuration.withHandler(handler)
        if (isClassHandler(handler.messageHandler)) {
          classes.push(handler.messageHandler as ClassConstructor<Handler>)
        }
      }
    }
    const workflows = [...(own?.workflows ?? [])]
    if (workflows.length) {
      configuration.withWorkflow(...workflows)
    }
    classes.push(
      ...workflows.filter(
        (workflow): workflow is ClassConstructor<never> =>
          typeof workflow === 'function'
      )
    )
    this.assertProvided(classes)
    this.registerFromTokens(configuration, own)

    let bus: BusInstance
    try {
      bus = configuration.withContainer(nestContainer(this.moduleRef)).build()
    } catch (error) {
      this.explainFailedStart()
      throw error
    }
    if (typeof (bus as Partial<BusInstance>).canStart !== 'boolean') {
      throw new BusCoreVersionNotSupported('BusInstance.canStart')
    }
    this.builtBus = bus
  }

  /**
   * Initializes the bus and, if it reads from its transport, starts it, unless its lifecycle is manual. If either
   * fails, it disposes the bus, so its connections don't keep the process running, and rethrows.
   */
  async onApplicationBootstrap(): Promise<void> {
    if (this.provisioning || this.lifecycle === 'manual') {
      return
    }
    const bus = this.getBuiltBus()
    try {
      await bus.initialize()
      if (bus.canStart) {
        await bus.start()
      }
    } catch (error) {
      this.explainFailedStart()
      try {
        await this.dispose(bus)
      } catch (disposeError) {
        this.logger.error(
          'Failed to dispose the bus after it failed to start',
          {
            bus: this.name,
            error: serializeError(disposeError)
          }
        )
      }
      throw error
    }
  }

  /**
   * Stops the bus, waiting for the messages it's handling. It runs after the `onModuleDestroy` of
   * every module that isn't global, since `BusModule` is.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.provisioning || !this.builtBus) {
      return
    }
    // Even if it was never started, so that withShutdownTimeout() limits what's sent from later hooks. One that's already
    // stopping, such as because a signal arrived, is waited for when it's disposed.
    if (this.builtBus.state !== BusState.Stopping) {
      await this.builtBus.stop()
    }
  }

  /**
   * Disposes the bus, after the `onApplicationShutdown` of every module that isn't global
   */
  async onApplicationShutdown(): Promise<void> {
    if (this.provisioning || !this.builtBus) {
      return
    }
    await this.dispose(this.builtBus)
  }

  /**
   * Disposes the bus once, whether the application failed to bootstrap or shut down
   */
  private async dispose(bus: BusInstance): Promise<void> {
    if (this.disposed) {
      return
    }
    this.disposed = true
    await bus.dispose()
  }

  /**
   * Names the classes registered by their providers' tokens, since the error that stopped the bus may only name
   * their messages
   */
  private explainFailedStart(): void {
    if (this.registeredFromTokens.length) {
      this.logger.error(
        `The bus failed to start with ${this.registeredFromTokens.join(', ')}, registered from factory providers, which earlier versions skipped. Fix what the error says for them too: run \`bus provision\`, add their message types or, if they clash with something, register them with another bus`,
        { bus: this.name, providers: this.registeredFromTokens }
      )
    }
  }

  private getBuiltBus(): BusInstance {
    // onModuleInit always runs first, and builds it or throws
    return this.builtBus as BusInstance
  }

  /**
   * Finds every handler and workflow registered with any bus in the application, by bus name, and checks every bus
   * they're registered with exists, once
   */
  private findRegistrations(): Map<string, BusRegistrations> {
    const registrations = new Map<string, BusRegistrations>()
    const registrationsFor = (busName: string): BusRegistrations => {
      let found = registrations.get(busName)
      if (!found) {
        found = this.emptyRegistrations()
        registrations.set(busName, found)
      }
      return found
    }

    const busNames = new Set<string>()
    for (const wrapper of this.discovery.getProviders()) {
      const instance: unknown = wrapper.instance
      if (instance instanceof BusLifecycleHost) {
        if (busNames.has(instance.name)) {
          throw new BusAlreadyRegistered(instance.name)
        }
        busNames.add(instance.name)
      } else if (instance instanceof BusFeatureRegistration) {
        const found = registrationsFor(instance.busName)
        instance.feature.handlers?.forEach(handler =>
          found.handlers.add(handler)
        )
        instance.feature.workflows?.forEach(workflow =>
          found.workflows.add(workflow)
        )
        found.needsMessageTypes ||= instance.generatedTypes
        found.registeredBy.add('BusModule.forFeature()')
      } else {
        this.assertFeatureResolved(wrapper)
      }
    }

    for (const wrapper of this.discovery.getProviders({
      metadataKey: BUS_HANDLER_METADATA.KEY
    })) {
      const handler = classOf(wrapper)
      if (!handler) {
        continue
      }
      const options = this.discovery.getMetadataByDecorator(
        BUS_HANDLER_METADATA,
        wrapper
      )
      const found = registrationsFor(options?.bus ?? DEFAULT_BUS_NAME)
      found.handlers.add(handler)
      found.needsMessageTypes ||= options?.generatedTypes ?? false
      found.registeredBy.add(handler.name)
    }
    for (const wrapper of this.discovery.getProviders({
      metadataKey: BUS_WORKFLOW_METADATA.KEY
    })) {
      const workflow = classOf(wrapper)
      if (!workflow) {
        continue
      }
      const options = this.discovery.getMetadataByDecorator(
        BUS_WORKFLOW_METADATA,
        wrapper
      )
      const found = registrationsFor(options?.bus ?? DEFAULT_BUS_NAME)
      found.workflows.add(workflow)
      found.needsMessageTypes ||= options?.generatedTypes ?? false
      found.registeredBy.add(workflow.name)
    }

    this.findFromTokens(registrations, busNames)

    for (const [busName, { registeredBy }] of registrations) {
      if (!busNames.has(busName)) {
        throw new BusNotRegistered(busName, [...registeredBy])
      }
    }
    return registrations
  }

  private emptyRegistrations(): BusRegistrations {
    return {
      handlers: new Set(),
      workflows: new Set(),
      fromTokens: new Map(),
      needsMessageTypes: false,
      registeredBy: new Set()
    }
  }

  /**
   * Finds decorated classes that discovery by metadata misses, by their providers' tokens, which the bus resolves them
   * by. They're registered when it's certain the provider gives an instance of them: it has one, as with a factory in
   * Nest 11.0, or it's a request-scoped or transient factory, which has none until a message is handled.
   * One for a bus that isn't registered is left for that check to reject. Any other gets a warning, as registering it
   * could deliver messages to an object that was meant to replace it, such as a test's override. One that its bus
   * already has is left alone.
   */
  private findFromTokens(
    registrations: Map<string, BusRegistrations>,
    busNames: Set<string>
  ): void {
    // Nest lists a decorated class provider before a test's override replaces it with a factory, and keeps it listed,
    // though the factory has no instance to read the class from
    const replaced = new Set(
      DECORATORS.flatMap(({ decorator }) =>
        this.discovery.getProviders({ metadataKey: decorator.KEY })
      )
        .filter(wrapper => !classOf(wrapper))
        .map(wrapper => wrapper.id)
    )
    // Whether each class can be registered
    const found = new Map<ClassConstructor<never>, boolean>()
    const add = (type: unknown, canRegister: boolean): void => {
      if (typeof type === 'function') {
        const key = type as ClassConstructor<never>
        found.set(key, canRegister || (found.get(key) ?? false))
      }
    }
    const providers = this.discovery.getProviders()
    for (const wrapper of providers) {
      // `useExisting` of another provider, which is looked at itself
      if (wrapper.isAlias || replaced.has(wrapper.id)) {
        continue
      }
      const token: unknown = wrapper.token
      const instanceType = instanceClassOf(wrapper)
      // A class provided under another token is only warned about
      add(instanceType, false)
      // A value in place of the class is meant to replace it, as with a test's `overrideProvider().useValue()`
      const isValue = !wrapper.metatype && instanceType !== token
      if (typeof token === 'function' && !isValue) {
        add(
          token,
          instanceType === token ||
            (!!wrapper.inject &&
              isDecorated(token as ClassConstructor<never>) &&
              providerScope(
                this.moduleRef,
                token as ClassConstructor<never>
              ) !== Scope.DEFAULT)
        )
      }
    }

    const listed = new Set<unknown>()
    const calledBy = new Set<unknown>()
    for (const { handlers, workflows } of registrations.values()) {
      for (const handler of handlers) {
        if (typeof handler === 'function') {
          listed.add(handler)
        } else {
          calledBy.add(handler.messageHandler)
        }
      }
      workflows.forEach(workflow => listed.add(workflow))
    }

    for (const [type, canRegister] of found) {
      for (const { decorator, kind, decoratorName } of DECORATORS) {
        // Only the decorated class itself, as discovery by metadata doesn't find subclasses either
        const options: BusRegistrationOptions & { generatedTypes?: boolean } =
          Reflect.getOwnMetadata(decorator.KEY, type)
        if (!options) {
          continue
        }
        const busName = options.bus ?? DEFAULT_BUS_NAME
        const isKnownBus = busNames.has(busName)
        if (canRegister) {
          // A listed class is already registered, but the bus it's decorated for still has to exist
          if (!isKnownBus || !listed.has(type)) {
            const own = registrations.get(busName) ?? this.emptyRegistrations()
            registrations.set(busName, own)
            own.fromTokens.set(type, kind)
            own.needsMessageTypes ||= options.generatedTypes ?? false
            own.registeredBy.add(type.name)
          }
          continue
        }
        // Every host sees every provider, so only one of them warns
        if (
          listed.has(type) ||
          calledBy.has(type) ||
          this.name !== [...busNames][0]
        ) {
          continue
        }
        const listing = [
          ...(options.bus ? [`bus: '${options.bus}'`] : []),
          `${kind}: [${type.name}]`,
          ...(options.generatedTypes ? ['generatedTypes: true'] : [])
        ].join(', ')
        const provide = providers.some(({ token }) => token === type)
          ? ''
          : 'provide it with the class as its token, '
        const name = options.bus ? `{ name: '${options.bus}' }` : ''
        const register = isKnownBus
          ? ''
          : `register that bus with BusModule.forRoot(${name}), `
        this.logger.warn(
          `${type.name} has ${decoratorName}, but BusModule didn't register it. Unless it's added to the bus in configure, or another handler calls it, its messages aren't handled by it. To register it, ${register}${provide}list it in BusModule.forFeature({ ${listing} }), run \`bus provision\` unless the bus auto-provisions, and if the bus has message types, generate them for its messages`,
          { bus: busName, provider: type.name }
        )
      }
    }
  }

  /**
   * Registers the classes found by their providers' tokens
   * @throws if the bus rejects one, unless it already has it
   */
  private registerFromTokens(
    configuration: BusConfigurationWithMessageTypes,
    own: BusRegistrations | undefined
  ): void {
    for (const [type, kind] of own?.fromTokens ?? []) {
      try {
        if (kind === 'handlers') {
          configuration.withHandler(type as ClassConstructor<Handler>)
        } else {
          configuration.withWorkflow(type)
        }
        this.registeredFromTokens.push(type.name)
      } catch (error) {
        // `configure` or handlerFor() already added it
        const isRegistered =
          error instanceof HandlerAlreadyRegistered ||
          (error instanceof WorkflowNameAlreadyRegistered &&
            !error.workflows.length)
        if (!isRegistered) {
          this.registeredFromTokens.push(type.name)
          this.explainFailedStart()
          throw error
        }
      }
    }
  }

  /**
   * Checks a `forFeatureAsync()` registration was created. Nest doesn't create a factory provider when it starts if
   * it depends on a request-scoped or transient provider, so its handlers would be silently left out.
   * @throws BusFeatureNotStatic if it wasn't
   */
  private assertFeatureResolved(wrapper: ProviderWrapper): void {
    const token: unknown = wrapper.token
    if (
      typeof token === 'symbol' &&
      token.description?.startsWith(BUS_FEATURE_TOKEN_PREFIX)
    ) {
      throw new BusFeatureNotStatic(
        token.description.slice(BUS_FEATURE_TOKEN_PREFIX.length)
      )
    }
  }

  /**
   * Checks every class handler and workflow registered through `BusModule` is a provider, so the bus can resolve it.
   * `bus.initialize()` checks those added in `configure` or `useFactory` too, but that's later, and never runs when
   * the application only provisions.
   * @throws BusClassNotProvided for the first that isn't
   */
  private assertProvided(classes: ClassConstructor<unknown>[]): void {
    for (const type of classes) {
      providerScope(this.moduleRef, type)
    }
  }
}
