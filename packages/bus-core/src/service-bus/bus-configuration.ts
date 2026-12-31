import {
  Message,
  MessageDeclaration,
  MessageTypes,
  mergeMessageTypes
} from '@node-ts/bus-messages'
import { ContainerAdapter } from '../container'
import { assertConstructibleWithoutContainer } from '../container/assert-classes-resolvable'
import { CustomResolver, DefaultHandlerRegistry, Handler } from '../handler'
import {
  assertHandlerRecognized,
  assertRegistrationRecognized
} from '../handler/assert-handler-recognized'
import { getMessageName } from '../handler/get-message-name'
import { HandlerDefinition } from '../handler/handler'
import { LoggerFactory, createDefaultLoggerFactory } from '../logger'
import { createNonThrowingLoggerFactory } from '../logger/non-throwing-logger'
import { MessageHandlingContext } from '../message-handling-context'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { BusMiddleware } from '../middleware'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { OutboxNotSupported } from '../outbox'
import { isOutboxPersistence } from '../outbox/outbox-persistence'
import { UnitOfWorkContext } from '../outbox/unit-of-work-context'
import {
  DelayedDeliveryOptions,
  InvalidParkingLimit
} from '../outgoing-message'
import { ResourceVerificationOptions } from '../provisioning'
import { Receiver } from '../receiver'
import { RecoverabilityPolicy, defaultRecoverability } from '../recoverability'
import { DEFAULT_MAX_LEASE_RENEWAL_MS } from '../recoverability/message-lease'
import {
  InvalidSchedule,
  Schedule,
  ScheduleAlreadyRegistered,
  SchedulesNotSupported
} from '../schedule'
import {
  DefaultMessageSerializer,
  JsonSerializer,
  Serializer
} from '../serialization'
import { InMemoryQueue, Transport } from '../transport'
import { assertTransportMethods } from '../transport/assert-transport-methods'
import { ClassConstructor, CoreDependencies, Milliseconds } from '../util'
import { MAX_TIMER_MS } from '../util/max-timer-ms'
import {
  WideEventReporter,
  WideEventsOptions,
  WideEventsOptionsInvalid
} from '../wide-events'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { Persistence } from '../workflow'
import { InMemoryPersistence } from '../workflow/persistence'
import { WorkflowRegistry } from '../workflow/registry/workflow-registry'
import { BusDependencies } from './bus-dependencies'
import { BusInstance } from './bus-instance'
import { discardUnhandledMessages } from './discard-unhandled-messages'
import {
  AbandonedMessageLimitInvalid,
  BusAlreadyInitialized,
  ConcurrencyInvalid,
  InvalidOperation,
  LeaseRenewalNotSupported,
  MaxLeaseRenewalInvalid,
  ShutdownTimeoutInvalid,
  TransportAlreadyInUse,
  UnhandledMessagesOptionsInvalid
} from './error'
import {
  HandlerRegistration,
  NeedsMessageTypes,
  UnrestoredCustomMessage,
  UnrestoredHandled,
  UnrestoredWorkflow,
  WorkflowRegistration
} from './needs-message-types'
import { UnhandledMessagesOptions } from './unhandled-messages-options'
import { WorkInProgress } from './work-in-progress'

/**
 * Gets the message type a class handler handles. A `messageType` getter is read from the prototype without
 * constructing the handler. A `messageType` class field only exists on instances, so for backwards compatibility
 * the handler is constructed without its dependencies just to read it.
 */
const resolveClassHandlerMessageType = (
  handler: ClassConstructor<Handler>
): MessageDeclaration<Message> =>
  handler.prototype.messageType ?? new handler().messageType

/**
 * Every transport instance a bus has been built with. A transport holds one queue and one connection, so it can
 * only belong to one bus. This holds no message state, and drops transports that are garbage collected.
 */
const TRANSPORTS_IN_USE = new WeakSet<Transport>()

/**
 * Configures a bus before it's built: its handlers and workflows, the transport and persistence it runs on, and how it
 * retries. Create one with `Bus.configure()`, and end with `build()`.
 */
export class BusConfiguration {
  private configuredTransport: Transport | undefined
  private concurrency = 1
  private busInstance: BusInstance | undefined
  private container: ContainerAdapter | undefined
  private workflowRegistry = new WorkflowRegistry()
  private handlerRegistry = new DefaultHandlerRegistry()
  private loggerFactory: LoggerFactory = createDefaultLoggerFactory()
  private serializer: Serializer | undefined
  private persistence: Persistence = new InMemoryPersistence()
  private middleware: BusMiddleware[] = []
  private recoverability: RecoverabilityPolicy = defaultRecoverability()
  private abandonedMessageLimit = 10
  // Undefined until withMaxLeaseRenewal() is called
  private maxLeaseRenewalMs: Milliseconds | undefined
  private shutdownTimeoutMs: Milliseconds | undefined
  private discardUnhandled: UnhandledMessagesOptions['discard'] = false
  private delayedDelivery: DelayedDeliveryOptions & { dispatch: boolean } = {
    dispatch: true
  }
  private scheduler = false
  private outbox = false
  private schedules: Schedule[] = []
  private autoProvision = false
  private verifyResources = true
  private verifySentMessages = false
  private sendOnly = false
  private wideEvents:
    { report: WideEventReporter; options: WideEventsOptions } | undefined
  private interruptSignals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM']
  private receiver: Receiver | undefined
  // Undefined until withMessageTypes() is called
  private messageTypes: MessageTypes[] | undefined
  private sentMessageNames: string[] | undefined

  /**
   * Constructs an instance of a bus from the configuration
   * @throws BusAlreadyInitialized if the bus has already been built
   * @throws ContainerNotRegistered if the constructor of a class handler or class workflow takes arguments and no
   * container is registered
   * @throws LeaseRenewalNotSupported if `withMaxLeaseRenewal()` was called with more than 0, and the transport doesn't
   * renew messages for the bus, or they come from a `Receiver`
   * @throws TransportMethodsMissing if the transport lacks a method that every transport must have
   * @throws TransportAlreadyInUse if the transport is already used by another bus
   * @throws OutboxNotSupported if `withOutbox()` was called and the persistence doesn't support it
   * @throws SchedulesNotSupported if `withSchedule()` was called and the persistence can't run transactions
   * @throws InvalidOperation if `withSchedule()` was called on a bus that can't be started, or whose transport has no name
   * @throws MessageTypesConflict if the message types passed to `withMessageTypes()` define a `$name` or type
   * differently
   * @throws MessageTypeReferenceNotFound if message types passed to `withMessageTypes()` refer to a type they
   * don't define
   */
  build(): BusInstance {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (!this.container) {
      // Fail now rather than on each message
      assertConstructibleWithoutContainer(
        this.handlerRegistry,
        this.workflowRegistry
      )
    }

    if (this.scheduler) {
      this.assertSchedulerConfiguration()
    }

    if (this.outbox && !isOutboxPersistence(this.persistence)) {
      throw new OutboxNotSupported(this.persistence.constructor.name)
    }

    const transport: Transport = this.configuredTransport || new InMemoryQueue()
    assertTransportMethods(transport)
    this.assertSchedulesArePossible(transport)
    if (TRANSPORTS_IN_USE.has(transport)) {
      throw new TransportAlreadyInUse(transport.constructor.name)
    }

    const requiresLeaseRenewal =
      !!this.maxLeaseRenewalMs && !this.sendOnly && !this.scheduler
    if (requiresLeaseRenewal && (this.receiver || !transport.renewLease)) {
      throw new LeaseRenewalNotSupported(
        transport.constructor.name,
        !!this.receiver
      )
    }

    const serializer = this.serializer ?? new JsonSerializer()
    const messageTypes = mergeMessageTypes(this.messageTypes ?? [])
    const messageHandlingContext = new MessageHandlingContext()
    const messageLifecycleContext = new MessageLifecycleContext()
    const unitOfWorkContext = new UnitOfWorkContext()

    // Transports, persistence and handler lookups log through it too, so none of them can fail on a log
    const loggerFactory = createNonThrowingLoggerFactory(this.loggerFactory)
    const settledMessages = new SettledMessageReporter(
      this.wideEvents,
      transport.endpointName,
      loggerFactory('@node-ts/bus-core:settled-message-reporter')
    )
    const coreDependencies: CoreDependencies = {
      loggerFactory,
      messageSerializer: new DefaultMessageSerializer(
        serializer,
        this.handlerRegistry,
        messageTypes
      )
    }
    const busDependencies: BusDependencies = {
      ...coreDependencies,
      container: this.container,
      handlerRegistry: this.handlerRegistry,
      serializer,
      messageTypes,
      hasMessageTypes: !!this.messageTypes,
      interruptSignals: this.interruptSignals,
      workInProgress: new WorkInProgress(),
      settledMessages
    }

    // Send-only buses use the persistence too, to store messages sent with deliverAfter or deliverAt
    this.persistence.prepare({ loggerFactory })
    if (!this.sendOnly) {
      this.workflowRegistry.prepare(
        busDependencies,
        this.persistence,
        messageHandlingContext,
        messageLifecycleContext,
        unitOfWorkContext
      )
    }

    transport.prepare(coreDependencies)
    TRANSPORTS_IN_USE.add(transport)

    this.busInstance = BusInstance['create'](
      transport,
      this.concurrency,
      this.workflowRegistry,
      busDependencies,
      new MiddlewarePipeline(
        busDependencies.workInProgress,
        this.buildMiddleware(loggerFactory)
      ),
      this.handlerRegistry,
      this.container,
      this.sendOnly,
      this.receiver,
      messageHandlingContext,
      messageLifecycleContext,
      this.recoverability,
      this.abandonedMessageLimit,
      this.maxLeaseRenewalMs ?? DEFAULT_MAX_LEASE_RENEWAL_MS,
      this.shutdownTimeoutMs,
      this.persistence,
      this.delayedDelivery,
      this.scheduler,
      this.outbox,
      this.schedules,
      unitOfWorkContext,
      {
        autoProvision: this.autoProvision,
        verifyResources: this.verifyResources,
        verifySentMessages: this.verifySentMessages,
        sentMessageNames: this.sentMessageNames,
        requiresLeaseRenewal
      }
    )
    return this.busInstance
  }

  /**
   * Gets the user's middleware, with the middleware that discards unhandled messages inside it if it's configured
   * @param loggerFactory creates loggers that don't throw
   */
  private buildMiddleware(loggerFactory: LoggerFactory): BusMiddleware[] {
    if (!this.discardUnhandled) {
      return this.middleware
    }
    return [
      ...this.middleware,
      discardUnhandledMessages(
        this.discardUnhandled,
        loggerFactory('@node-ts/bus-core:discard-unhandled-messages')
      )
    ]
  }

  /**
   * Provisions everything the bus needs, such as its queue, topics, subscriptions, tables and indexes, when it
   * initializes, as `bus.provision()` would. Meant for local development and tests: in production, provision at
   * deploy time with `bus provision` from @node-ts/bus-cli, so the service runs without permission to create
   * anything.
   *
   * Without it, `initialize()` creates nothing, and checks that what the bus needs exists (see
   * `withResourceVerification()`).
   * @default off
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * const bus = Bus.configure()
   *   .withTransport(transport)
   *   .withHandler(orderPlacedHandler)
   *   .withAutoProvision()
   *   .build()
   * await bus.initialize() // creates the queue, topics and subscriptions
   */
  withAutoProvision(): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.autoProvision = true
    return this
  }

  /**
   * Sets whether `initialize()` checks that everything the bus needs exists, such as its queue, topics,
   * subscriptions, tables and indexes, and throws `ResourcesNotProvisioned` naming anything that doesn't. The check
   * only uses read-only calls, such as SQS's `GetQueueUrl`, but each adapter documents the permissions they need.
   * Turn it off when the service's credentials can't be given those permissions.
   *
   * The topic or exchange of a message the bus only sends isn't checked, unless `sentMessages` is set or a schedule sends it:
   * a send to one that doesn't exist then rejects.
   *
   * It's skipped when the bus is configured with `withAutoProvision()`, which has just created everything.
   * @param verify whether to check, or what to check as well
   * @default true
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * Bus.configure().withResourceVerification(false)
   * @example
   * // Don't start if the topic of RoomReserved doesn't exist
   * Bus.configure().withSentMessages(RoomReserved).withResourceVerification({ sentMessages: true })
   */
  withResourceVerification(
    verify: boolean | ResourceVerificationOptions
  ): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    // JavaScript can pass any value, such as a setting that isn't set, and any falsy one turns the check off
    this.verifyResources = !!verify
    this.verifySentMessages =
      typeof verify === 'object' && !!verify?.sentMessages
    return this
  }

  /**
   * Configures the bus as a dedicated scheduler, which only sends the scheduled messages in its persistence once
   * they're due, for every service that uses the same persistence. It doesn't receive: its transport sets up no
   * queue, and `start()` only starts sending scheduled messages. It doesn't need the message types of the messages
   * it sends, since it sends each one as it was stored.
   *
   * Pair it with `withDelayedDelivery({ dispatch: false })` on the services, so only the scheduler sends them.
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * const scheduler = Bus.configure()
   *   .withTransport(transport)
   *   .withPersistence(postgresPersistence)
   *   .asScheduler()
   *   .build()
   * await scheduler.initialize()
   * await scheduler.start()
   */
  asScheduler(): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.scheduler = true
    return this
  }

  /**
   * Checks a bus configured with `asScheduler()` has nothing else to do
   * @throws InvalidOperation if it's also send-only, has dispatching turned off, or has handlers, workflows or a
   * receiver
   */
  private assertSchedulerConfiguration(): void {
    const conflicts: [boolean, string][] = [
      [this.sendOnly, 'asSendOnly()'],
      [
        !this.delayedDelivery.dispatch,
        'withDelayedDelivery({ dispatch: false })'
      ],
      [!!this.receiver, 'withReceiver()'],
      [
        this.handlerRegistry.getMessageNames().length > 0 ||
          this.handlerRegistry.getResolvers().length > 0,
        'withHandler() or withCustomHandler()'
      ],
      [this.workflowRegistry.hasWorkflowsToInitialize(), 'withWorkflow()']
    ]
    const conflict = conflicts.find(([applies]) => applies)
    if (conflict) {
      throw new InvalidOperation(
        `A bus configured with asScheduler() only sends scheduled messages, so it can't also use ${conflict[1]}. Use a separate bus for that.`
      )
    }
  }

  /**
   * Checks that the bus can send the messages of its schedules
   * @throws SchedulesNotSupported if the persistence can't run transactions
   * @throws InvalidOperation if the bus can't be started, or its transport has no name to tell its schedules by
   */
  private assertSchedulesArePossible(transport: Transport): void {
    if (!this.schedules.length) {
      return
    }
    if (this.sendOnly || this.receiver) {
      throw new InvalidOperation(
        `A bus with ${this.sendOnly ? 'asSendOnly()' : 'withReceiver()'} can't have schedules, since it isn't started and so can't send when they're due. Move withSchedule() to a bus that runs all the time, such as one configured with asScheduler().`
      )
    }
    if (!isOutboxPersistence(this.persistence)) {
      throw new SchedulesNotSupported(this.persistence.constructor.name)
    }
    if (!transport.endpointName) {
      throw new InvalidOperation(
        `A bus with schedules needs a name of its own, or another service's schedules with the same ids could be taken for its own. Give ${transport.constructor.name} a queue name.`
      )
    }
  }

  /**
   * Has the bus send a message again and again, such as every night. The database keeps track of what was sent, so however many
   * instances of the service run, each time is sent for once. After downtime, only the latest time that was missed is.
   *
   * Every instance that's started sends, so there's nothing else to run. Declare a schedule on one bus only: on two, such as
   * a service and its scheduler, it's sent by both. A schedule that's no longer declared is no longer sent.
   *
   * It needs a persistence that supports transactions, as `withOutbox()` does, but not `withOutbox()` itself. Run
   * `bus provision` before the version with the first schedule is deployed, since it needs a table or collection.
   * @param schedules what `defineSchedule()` returned
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws ScheduleAlreadyRegistered if the bus has a schedule with the same id
   * @throws InvalidSchedule if a schedule isn't from `defineSchedule()`
   * @example
   * Bus.configure()
   *   .withPersistence(postgresPersistence)
   *   .withHandler(generateReportHandler)
   *   .withSchedule(nightlyReport)
   */
  withSchedule(...schedules: Schedule[]): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    for (const schedule of schedules) {
      if (typeof schedule?.createMessage !== 'function') {
        // Only what kind of thing it is, since a message passed by mistake holds data
        const { $name } = (schedule ?? {}) as Partial<Message>
        const given =
          typeof $name === 'string' ? `the message ${$name}` : typeof schedule
        throw new InvalidSchedule(
          undefined,
          `withSchedule() takes what defineSchedule() returns, and was given ${given}. If that's undefined, look for a circular import between the module that declares the schedule and the one that configures the bus`
        )
      }
      if (this.schedules.some(({ id }) => id === schedule.id)) {
        throw new ScheduleAlreadyRegistered(schedule.id)
      }
      this.schedules.push(schedule)
    }
    return this
  }

  /**
   * Makes the bus handle each message in a transaction of its persistence, so the workflow state its handlers save
   * and the messages they send are kept together, or not at all. The messages are stored in the transaction and sent
   * once it's committed. If one can't be sent then, it stays in the persistence and a started bus that uses the same
   * persistence sends it, so it's never lost. If a handler fails, nothing is saved or sent.
   *
   * Handlers can save their own data in the same transaction, through the persistence's accessor, such as
   * `postgresTransaction(ctx)` from `@node-ts/bus-postgres`, and `bus.transaction()` does the same outside a handler.
   *
   * It also keeps an inbox: each message's `messageId` is recorded with the transport's `endpointName` first in its
   * transaction, and a copy of a message this endpoint has already handled, such as one sent again because the process
   * stopped after sending it and before deleting it from the persistence, or redelivered by the broker, is deleted
   * without running its handlers. Records are kept for 7 days. A message without a `messageId` is always handled.
   *
   * Each message holds a transaction, such as a database connection, while it's handled, so allow for as many as the
   * bus' concurrency.
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * const bus = Bus.configure()
   *   .withPersistence(new PostgresPersistence({ connection, schemaName: 'workflows' }))
   *   .withOutbox()
   *   .build()
   */
  withOutbox(): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.outbox = true
    return this
  }

  /**
   * Configure the bus to only send messages and not receive them. No queues or subscriptions are provisioned for
   * this service, only a topic or exchange for each message it lists with `withSentMessages()` or has message types
   * for (see `withMessageTypes()`).
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  asSendOnly(): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.sendOnly = true
    return this
  }

  /**
   * Registers handlers, each for one type of message. The transport subscribes to these messages, and passes each one
   * it receives to its handlers.
   *
   * Messages travel as JSON, so a message with a field that JSON can't restore, such as a `Date`, doesn't compile here.
   * Call `withMessageTypes()` with its generated message types first, and register the handler on what that returns.
   * @param handlers what `handlerFor` returns, or classes that implement `Handler`
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws HandlerNotRecognized if a handler is neither declared with `handlerFor` nor a class with a `handle`
   * method, such as a class that holds an arrow function in a `handle` property
   */
  withHandler<TMessages extends readonly unknown[]>(
    ...handlers: {
      [K in keyof TMessages]: HandlerRegistration<TMessages[K]> &
        NeedsMessageTypes<UnrestoredHandled<TMessages[K]>>
    }
  ): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    // The compiler has checked each one against its own message
    for (const handlerToAdd of handlers as readonly unknown[] as readonly HandlerRegistration<any>[]) {
      assertRegistrationRecognized(handlerToAdd)
      if ('messageHandler' in handlerToAdd) {
        this.handlerRegistry.register(
          handlerToAdd.messageType,
          handlerToAdd.messageHandler as HandlerDefinition
        )
      } else {
        this.handlerRegistry.register(
          resolveClassHandlerMessageType(
            handlerToAdd as ClassConstructor<Handler>
          ),
          handlerToAdd as ClassConstructor<Handler>
        )
      }
    }

    return this
  }

  /**
   * Registers a custom handler that receives messages from external systems, or messages that don't implement the
   * Message interface from @node-ts/bus-messages. As with `withHandler()`, a message with a field that JSON can't
   * restore doesn't compile, unless it's typed `any` or `unknown`.
   * @param messageHandler A handler that receives the custom message
   * @param customResolver A discriminator that determines if an incoming message should be mapped to this handler.
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws HandlerNotRecognized if the handler is neither a function nor a class with a `handle` method
   */
  withCustomHandler<MessageType>(
    // The indexed access stops MessageType being inferred from the check
    messageHandler: HandlerDefinition<MessageType> &
      NeedsMessageTypes<
        UnrestoredCustomMessage<
          [MessageType][MessageType extends any ? 0 : never]
        >
      >,
    customResolver: CustomResolver<MessageType>
  ): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    assertHandlerRecognized(messageHandler)
    this.handlerRegistry.registerCustom(messageHandler, customResolver)
    return this
  }

  /**
   * Register a workflow definition so that all of the messages it depends on will be subscribed to
   * and forwarded to the handlers inside the workflow. As with `withHandler()`, a workflow whose state or messages have
   * a field that JSON can't restore, such as a `Date`, needs `withMessageTypes()` first.
   * @param workflow Classes that extend `Workflow`, or workflows declared with `defineWorkflow`
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws WorkflowNotRecognized if a workflow is neither a class that extends `Workflow` nor declared with
   * `defineWorkflow`
   * @throws WorkflowNameAlreadyRegistered if a workflow is registered twice, or the states of two declared with
   * `defineWorkflow` have the same `$name`. If one of them is a class, `provision()` or `initialize()` throws it.
   * @example
   * Bus.configure().withWorkflow(OrderWorkflow, defineWorkflow(ShippingState).startedBy(OrderPaid, ...))
   */
  withWorkflow<const TWorkflows extends readonly WorkflowRegistration[]>(
    ...workflow: {
      [K in keyof TWorkflows]: TWorkflows[K] &
        NeedsMessageTypes<UnrestoredWorkflow<TWorkflows[K]>>
    }
  ): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    ;(workflow as readonly WorkflowRegistration[]).forEach(workflowToRegister =>
      this.workflowRegistry.register(workflowToRegister)
    )
    return this
  }

  /**
   * Configures Bus to use a different transport than the default MemoryQueue. A transport instance holds one
   * queue and one connection, so each bus needs its own instance.
   * @param transport the transport to send and receive messages with
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  withTransport(transport: Transport): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.configuredTransport = transport
    return this
  }

  /**
   * Configures Bus to use a different logging provider than the default console logger
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  withLogger(loggerFactory: LoggerFactory): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.loggerFactory = loggerFactory
    return this
  }

  /**
   * Configures Bus to use a different serialization provider. The provider is responsible for
   * transforming messages to/from a serialized representation, as well as ensuring all object
   * properties are a strong type. The bus passes its message types (see `withMessageTypes()`) to the
   * serializer each time it restores an object, so one serializer can be shared by several buses.
   * @default JsonSerializer
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  withSerializer(serializer: Serializer): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.serializer = serializer
    return this
  }

  /**
   * Gives the bus the message types generated by `bus generate-message-types` (from `@node-ts/bus-cli`), which
   * say how to restore the Dates, Maps, Sets, bigints and classes of each message and workflow state it
   * receives. A bus whose messages and workflow state only have fields that JSON restores, such as strings, numbers,
   * booleans, and objects and arrays of them, doesn't need it.
   *
   * **Call it before registering handlers and workflows, and register them on what it returns.** The compiler rejects
   * messages with fields that JSON can't restore on a configuration that hasn't been given message types.
   *
   * Once it's called, even with no arguments, every message the bus handles and every workflow state it persists needs
   * message types, including those with only JSON fields, or `initialize()` throws `MessageTypesMissing`. So pass the
   * `messageTypes` export of every generated file whose messages the bus handles. Calling this again adds to the
   * message types already passed. Send-only buses aren't checked.
   * @param messageTypes the message types of one or more generated files
   * @returns the same configuration, typed so that handlers and workflows of any message can be registered on it
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * import { messageTypes as orderMessageTypes } from '@my-org/order-messages'
   * import { messageTypes } from './message-types.generated'
   *
   * const bus = Bus.configure()
   *   .withMessageTypes(orderMessageTypes, messageTypes)
   *   .withHandler(orderPlacedHandler)
   *   .build()
   */
  withMessageTypes(
    ...messageTypes: MessageTypes[]
  ): BusConfigurationWithMessageTypes & SubclassOf<BusConfiguration, this> {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.messageTypes = [...(this.messageTypes ?? []), ...messageTypes]
    return this as unknown as BusConfigurationWithMessageTypes &
      SubclassOf<BusConfiguration, this>
  }

  /**
   * Lists the messages the bus sends or publishes, from its handlers or anywhere else, so that `bus provision` creates
   * a topic or exchange for each, and allows the service to send to it. Messages it handles, or has message types for
   * (see `withMessageTypes()`), are already known and can be left out.
   *
   * Only transports that route each message through a topic or exchange of its own need it, such as SQS, RabbitMQ and
   * Azure Service Bus. The fields of the messages aren't checked, since it's their receiver that restores them. Call it
   * with no arguments if the bus sends nothing else. Calling it again adds to the messages already listed.
   * @param messages message classes, or definitions from `defineCommand` or `defineEvent`
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws MessageNameMissing if a message has no static `NAME`, or is `undefined` because of a circular import
   * @throws MessageNameInherited if a message class only has the `NAME` of the class it extends
   * @example
   * Bus.configure()
   *   .withTransport(sqsTransport)
   *   .withHandler(reserveRoomHandler)
   *   .withSentMessages(RoomReserved) // reserveRoomHandler publishes it
   */
  withSentMessages(...messages: MessageDeclaration<any>[]): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.sentMessageNames = [
      ...(this.sentMessageNames ?? []),
      ...messages.map(getMessageName)
    ]
    return this
  }

  /**
   * Configures Bus to use a different persistence provider than the default InMemoryPersistence provider.
   * This stores workflow state, and messages sent with `deliverAfter` or `deliverAt` until they're due. The
   * default `InMemoryPersistence` loses both when the process stops.
   * @default InMemoryPersistence
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * Bus.configure().withPersistence(new PostgresPersistence({ connection, schemaName: 'workflows' }))
   */
  withPersistence(persistence: Persistence): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.persistence = persistence
    return this
  }

  /**
   * Sets the message handling concurrency beyond the default value of 1, which will increase the number of messages
   * handled in parallel.
   * @param concurrency how many messages to handle at once, an integer of 1 or more
   * @default 1
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws ConcurrencyInvalid if it isn't a positive integer, such as `NaN` from an environment variable that isn't
   * set
   */
  withConcurrency(concurrency: number): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new ConcurrencyInvalid(concurrency)
    }

    this.concurrency = concurrency
    return this
  }

  /**
   * Sets how long the bus keeps a message from being delivered again while it's still being handled. SQS, PostgreSQL,
   * Redis and NATS only hide a message for a while (30 seconds by default). The bus renews that time every third of it, until the
   * message is settled or this long has passed since it was read.
   *
   * `ctx.signal` is then aborted with `MessageLeaseEnded`, a third of that time before the message is delivered again. It
   * never shortens the transport's own time. Set it above how long your slowest handler takes. A message whose handler
   * hangs is only tried again once it has passed.
   *
   * `InMemoryQueue`, RabbitMQ, Azure Service Bus and a `Receiver` hold messages in ways of their own, so with those,
   * `build()` throws `LeaseRenewalNotSupported` if this isn't 0. Call it where you choose the transport.
   * @param maxRenewalMs how long, in milliseconds, or 0 to renew nothing
   * @default 300_000 (5 minutes)
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws MaxLeaseRenewalInvalid if it isn't a finite number of 0 or more
   * @example
   * // Handlers take up to 15 minutes
   * Bus.configure().withMaxLeaseRenewal(15 * 60_000)
   */
  withMaxLeaseRenewal(maxRenewalMs: Milliseconds): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (!Number.isFinite(maxRenewalMs) || maxRenewalMs < 0) {
      throw new MaxLeaseRenewalInvalid(maxRenewalMs)
    }

    this.maxLeaseRenewalMs = maxRenewalMs
    return this
  }

  /**
   * Limits how long the bus takes to stop. `stop()` and `dispose()` share this time, added up. The time between them isn't
   * counted, and `start()` gives it back.
   *
   * Shortly before it's up (a fifth of it, and 5 seconds at most), `ctx.signal` is aborted with `BusShuttingDown`, so that
   * handlers can stop. When it's up, `stop()` resolves, and `dispose()` closes the connections. What a handler still saves
   * or sends after that is dropped, and its message is delivered again. A send outside a handler, once the bus was told to
   * stop, rejects with `SendTimedOutAtShutdown` when the time is up. If `stop()` used up all of it, a send has 1 second until
   * `start()` is called.
   *
   * Without it, the bus waits for handlers for as long as they take, and then for up to 25 seconds in `stop()`, and again in
   * `dispose()`, for its broker and database. Set it 5 seconds below what your platform gives a process to end, which is
   * 30 seconds by default on Kubernetes and ECS, and 10 for `docker stop`.
   * @param timeoutMs how long, in milliseconds
   * @default no limit
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws ShutdownTimeoutInvalid if it isn't a number above 0 that a timer can wait for (about 24 days)
   * @example
   * // Kubernetes kills the process after 30 seconds
   * Bus.configure().withShutdownTimeout(25_000)
   */
  withShutdownTimeout(timeoutMs: Milliseconds): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_TIMER_MS
    ) {
      throw new ShutdownTimeoutInvalid(timeoutMs, MAX_TIMER_MS)
    }

    this.shutdownTimeoutMs = timeoutMs
    return this
  }

  /**
   * Use a local dependency injection/IoC container to resolve handlers
   * and workflows. If the adapter has `isRegistered`, `initialize()` checks every class handler and workflow with it.
   * @param container An adapter to an existing DI container to fetch class instances from
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  withContainer(container: ContainerAdapter): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.container = container
    return this
  }

  /**
   * Adds middleware to the bus' pipeline. Each `BusMiddleware` can wrap any of three stages:
   * - `incoming`: the handling of each received message, around all of its handlers
   * - `handler`: each call of a handler or workflow handler, inside its outbox
   * - `outgoing`: each `send()` and `publish()`, before the message is buffered or sent, where it can change the
   * attributes or set native transport headers
   *
   * Within each stage, middleware runs in the order it's registered, with the first registered outermost. Calling
   * this again adds to the middleware already registered.
   * @param middleware the middleware to add
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * Bus.configure().withMiddleware({
   *   incoming: async (context, next) => {
   *     const started = Date.now()
   *     await next()
   *     console.log(`${context.message.$name} handled in ${Date.now() - started}ms`)
   *   }
   * })
   */
  withMiddleware(...middleware: BusMiddleware[]): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.middleware.push(...middleware)
    return this
  }

  /**
   * Reports each message the bus handles as one wide event: a single record with its name and ids, the handlers, the
   * attempt, how long it waited and took, how it ended, the messages it sent, and the fields that handlers add with
   * `ctx.addTelemetryFields()`. Pass it on to the logger or observability tool you already use.
   *
   * There's one for each attempt, once the message has been deleted, returned or dead-lettered. If `dispose()` stops waiting for
   * a message, it's reported then. Only a process that's killed reports nothing, and the next attempt then says so in
   * `abandonedDeliveries`. An event never holds the message's body, attributes or return address, or workflow state.
   *
   * What's reported is decided once the outcome is known. Failures are always reported. To report fewer successes, set
   * `sampleSuccesses`. Calling this again replaces the function and options.
   * @param report called with each event. It's not waited for, and if it throws or rejects, that's logged and the message isn't
   * affected. It's called on the thread that handles messages, so do slow work elsewhere.
   * @param options which successes to report
   * @default no events
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws WideEventsOptionsInvalid if `report` isn't a function, `sampleSuccesses` isn't a number from 0 to 1, or `slowerThanMs`
   * isn't 0 or more
   * @example
   * Bus.configure().withWideEvents(event => logger.info(event))
   * @example
   * // 1% of the successes, all that took over a second, and everything that failed
   * Bus.configure().withWideEvents(event => logger.info(event), {
   *   sampleSuccesses: 0.01,
   *   slowerThanMs: 1_000
   * })
   */
  withWideEvents(
    report: WideEventReporter,
    options: WideEventsOptions = {}
  ): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (typeof report !== 'function') {
      throw new WideEventsOptionsInvalid('report', report)
    }
    const { sampleSuccesses, slowerThanMs } = options
    if (
      sampleSuccesses !== undefined &&
      !(
        typeof sampleSuccesses === 'number' &&
        sampleSuccesses >= 0 &&
        sampleSuccesses <= 1
      )
    ) {
      throw new WideEventsOptionsInvalid('sampleSuccesses', sampleSuccesses)
    }
    if (
      slowerThanMs !== undefined &&
      !(typeof slowerThanMs === 'number' && slowerThanMs >= 0)
    ) {
      throw new WideEventsOptionsInvalid('slowerThanMs', slowerThanMs)
    }

    this.wideEvents = { report, options: { sampleSuccesses, slowerThanMs } }
    return this
  }

  /**
   * Sets how the bus takes part in delayed delivery. By default every started bus whose persistence stores outgoing
   * messages sends the scheduled messages in it once they're due. Turn `dispatch` off to leave that to another bus on
   * the same persistence, such as a dedicated scheduler, while this bus still schedules messages with `deliverAfter`
   * and `deliverAt`.
   *
   * Set `parkAfterRefusals` to stop retrying a stored message that the transport keeps refusing. Called again, it only
   * changes the options it's given.
   * @param options how the bus takes part in delayed delivery
   * @default { dispatch: true }
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws InvalidParkingLimit if `parkAfterRefusals` isn't a whole number of 1 or more
   * @example
   * // A service whose scheduled messages are sent by a dedicated scheduler
   * Bus.configure()
   *   .withPersistence(postgresPersistence)
   *   .withDelayedDelivery({ dispatch: false })
   */
  withDelayedDelivery(options: DelayedDeliveryOptions): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    const { dispatch, parkAfterRefusals } = options
    if (
      parkAfterRefusals !== undefined &&
      (!Number.isSafeInteger(parkAfterRefusals) || parkAfterRefusals < 1)
    ) {
      throw new InvalidParkingLimit(parkAfterRefusals)
    }
    this.delayedDelivery = {
      dispatch: dispatch ?? this.delayedDelivery.dispatch,
      parkAfterRefusals:
        parkAfterRefusals ?? this.delayedDelivery.parkAfterRefusals
    }
    return this
  }

  /**
   * Sets the recoverability policy, which decides what happens each time handling a message fails: retry it after
   * a delay, or move it to the dead letter queue with its failure metadata. Messages failed with `failMessage()`
   * always go to the dead letter queue without consulting it. A message the bus has no handler for fails with a
   * `HandlerNotRegistered` error (see `withUnhandledMessages()`), so a policy that never dead-letters keeps retrying it.
   * @param policy a function of the failure that returns `retry(delay)` or `deadLetter()`, such as one built by
   * `defaultRecoverability()`
   * @default defaultRecoverability(), which makes 10 attempts with exponentially growing delays
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * Bus.configure().withRecoverability(
   *   defaultRecoverability({ maxAttempts: 5, delay: 1_000, unrecoverable: [ValidationError] })
   * )
   * @example
   * // A policy of your own
   * Bus.configure().withRecoverability(({ failedAttempts }) =>
   *   failedAttempts < 3 ? retry(500) : deadLetter()
   * )
   */
  withRecoverability(policy: RecoverabilityPolicy): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.recoverability = policy
    return this
  }

  /**
   * Sets how many times in a row a message may be handled without finishing, because the process stopped or its lease ran
   * out, before it's moved to the dead letter queue. Other messages that are also on their last attempt wait for it.
   * `Infinity` turns it off. Failures that the bus catches aren't counted: those are for `withRecoverability()`.
   *
   * It has no effect with SQS, AWS Lambda and Azure Service Bus, which dead-letter such a message themselves after
   * `maxReceiveCount` or `maxDeliveryCount` deliveries.
   *
   * Use 2 or more with RabbitMQ. It counts a message that was received but not handled yet when the bus stopped, so a
   * limit of 1 can dead-letter one that no handler ever got.
   * @param limit how many times, an integer of 1 or more, or `Infinity`
   * @default 10
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws AbandonedMessageLimitInvalid if it isn't a positive integer or `Infinity`
   * @example
   * // Handlers that need a lot of memory: stop a message that runs out of it sooner
   * Bus.configure().withAbandonedMessageLimit(3)
   */
  withAbandonedMessageLimit(limit: number): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    if (limit !== Infinity && (!Number.isInteger(limit) || limit < 1)) {
      throw new AbandonedMessageLimitInvalid(limit)
    }

    this.abandonedMessageLimit = limit
    return this
  }

  /**
   * Sets which of the messages that the bus has no handler for are discarded. By default none are: the message fails
   * with a `HandlerNotRegistered` error, which the recoverability policy retries and then moves to the dead letter
   * queue. During a rolling deployment that keeps a new message type that's read by an old instance, until a new
   * instance reads it.
   *
   * Discard the messages of a subscription that's no longer needed until the subscription is removed, or those of
   * another system that no custom handler matches. Middleware sees a discarded message as handled. The bus logs a
   * warning the first time it deletes a message of each name.
   * @param options which messages to discard
   * @default { discard: false }
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @throws UnhandledMessagesOptionsInvalid if `discard` is anything but a boolean or a function
   * @example
   * // Delete the messages of a handler that was removed, and keep any other
   * Bus.configure().withUnhandledMessages({
   *   discard: ({ $name }) => $name === 'my-app/order-archived'
   * })
   * @example
   * // Delete every message without a handler
   * Bus.configure().withUnhandledMessages({ discard: true })
   */
  withUnhandledMessages(options: UnhandledMessagesOptions): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    // Checked at runtime for JavaScript, where a mistake would silently discard nothing
    const discard: unknown = (options as UnhandledMessagesOptions | undefined)
      ?.discard
    if (typeof discard !== 'boolean' && typeof discard !== 'function') {
      throw new UnhandledMessagesOptionsInvalid(discard)
    }

    this.discardUnhandled = options.discard
    return this
  }

  /**
   * Sets the process signals that shut the bus down, replacing the defaults. Pass an empty array to listen for none, so
   * a host such as NestJS or AWS Lambda can own shutdown and call `bus.stop()` or `bus.dispose()` itself.
   *
   * On the first signal the bus disposes itself once the messages being handled are finished, so that the process can
   * end. If anything other than a bus listens for that signal too, it only stops, and the application calls
   * `bus.dispose()` when it's done sending. If it hasn't 5 seconds after the bus stopped, the bus logs a warning.
   *
   * Signals within a second of the first are taken for repeats of it. After that the bus no longer listens, so the next
   * one ends the process.
   *
   * When every bus in the process is send-only or still initializing, the signal is left to the application or Node.js.
   * Linux ignores it if the process is process 1 of a container, so a bus that's initializing is then disposed.
   * @param signals The signals that shut the bus down
   * @default ['SIGINT', 'SIGTERM']
   * @throws BusAlreadyInitialized if called after the bus has been built
   * @example
   * // Let the host handle SIGINT and SIGTERM
   * Bus.configure().withInterruptSignals([])
   * @example
   * // Also shut down on SIGUSR2
   * Bus.configure().withInterruptSignals(['SIGINT', 'SIGTERM', 'SIGUSR2'])
   */
  withInterruptSignals(signals: NodeJS.Signals[]): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.interruptSignals = Array.from(new Set(signals))
    return this
  }

  /**
   * Register a receiving mechanism that will be used to receive messages and deliver
   * them to the dispatcher.
   *
   * Usually the bus will connect to a transport and receive messages directly. However
   * a different receiver plugin can be used that will become responsible for this instead.
   *
   * Once the bus is configured, messages can be received by passing the received message into bus.receive().
   *
   * @param receiver The receiver mechanism to use, or `undefined` to use the default behaviour
   * @throws BusAlreadyInitialized if called after the bus has been built
   */
  withReceiver(receiver: Receiver | undefined): this {
    if (!!this.busInstance) {
      throw new BusAlreadyInitialized()
    }

    this.receiver = receiver
    return this
  }
}

/** A subclass, to keep its own methods, or `unknown` for the base class, which would only repeat its signatures */
type SubclassOf<TBase, TSubclass> = [TBase] extends [TSubclass]
  ? unknown
  : TSubclass

declare const messageTypesGiven: unique symbol

/**
 * A configuration that was given message types with `withMessageTypes()`. The compiler doesn't check what's registered
 * on it: `initialize()` checks that every handled message and workflow state has message types instead.
 *
 * Take it as a parameter in a helper that registers any message. A configuration without message types isn't
 * assignable to it.
 * @example
 * const registerHandlers = (bus: BusConfigurationWithMessageTypes) => bus.withHandler(paymentTakenHandler)
 *
 * registerHandlers(Bus.configure().withMessageTypes(messageTypes))
 */
export interface BusConfigurationWithMessageTypes extends BusConfiguration {
  /**
   * Only exists in the types, so a configuration without message types isn't mistaken for one with them
   */
  readonly [messageTypesGiven]: true

  /**
   * Registers handlers, as `BusConfiguration.withHandler()` does, of messages with any fields
   * @param handlers what `handlerFor` returns, or classes that implement `Handler`
   */
  withHandler<TMessages extends readonly unknown[]>(
    ...handlers: { [K in keyof TMessages]: HandlerRegistration<TMessages[K]> }
  ): this

  /**
   * Registers a custom handler, as `BusConfiguration.withCustomHandler()` does, of a message with any fields
   * @param messageHandler A handler that receives the custom message
   * @param customResolver A discriminator that determines if an incoming message should be mapped to this handler.
   */
  withCustomHandler<MessageType>(
    messageHandler: HandlerDefinition<MessageType>,
    customResolver: CustomResolver<MessageType>
  ): this

  /**
   * Registers workflows, as `BusConfiguration.withWorkflow()` does, with any fields in their state and messages
   * @param workflow Classes that extend `Workflow`, or workflows declared with `defineWorkflow`
   */
  withWorkflow<const TWorkflows extends readonly WorkflowRegistration[]>(
    ...workflow: { [K in keyof TWorkflows]: TWorkflows[K] }
  ): this
}
