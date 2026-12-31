import { Command, Event } from '@node-ts/bus-messages'
import { ContainerAdapter } from '../container'
import { assertContainerResolvesClasses } from '../container/assert-classes-resolvable'
import {
  DeadLetterList,
  DeadLettersChange,
  DeadLettersSelection,
  ListDeadLettersOptions
} from '../dead-letters'
import { DeadLetters } from '../dead-letters/dead-letters'
import { BusSender, HandlerRegistry } from '../handler'
import { HandlerDispatcher } from '../handler/handler-dispatcher'
import { BusHealth } from '../health'
import { HealthReporter } from '../health/health-reporter'
import { Logger } from '../logger'
import { MessageHandlingContext } from '../message-handling-context'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { OutboxNotEnabled, TransactionContext } from '../outbox'
import { Outbox } from '../outbox/outbox'
import {
  isOutboxPersistence,
  OutboxPersistence
} from '../outbox/outbox-persistence'
import { OutboxRunner } from '../outbox/outbox-runner'
import { UnitOfWorkContext } from '../outbox/unit-of-work-context'
import {
  DelayedDeliveryNotSupported,
  DelayedDeliveryOptions,
  ListParkedMessagesOptions,
  ParkedMessagesSelection,
  ParkedOutgoingMessage,
  SendOptions
} from '../outgoing-message'
import { DelayedDelivery } from '../outgoing-message/delayed-delivery'
import { MessageSender } from '../outgoing-message/message-sender'
import { ParkedMessages } from '../outgoing-message/parked-messages'
import { TransportSender } from '../outgoing-message/transport-sender'
import {
  ProvisioningPlan,
  ProvisionOptions,
  PruneOptions,
  PruningPlan
} from '../provisioning'
import {
  BusProvisioner,
  BusProvisionerOptions
} from '../provisioning/bus-provisioner'
import { Receiver } from '../receiver'
import { BatchReceiver } from '../receiver/batch-receiver'
import { RecoverabilityPolicy } from '../recoverability'
import {
  AbandonedMessageGuard,
  DEFAULT_ISOLATION_TIMINGS
} from '../recoverability/abandoned-message-guard'
import { MessageLease } from '../recoverability/message-lease'
import { MessageSettler } from '../recoverability/message-settler'
import { Schedule } from '../schedule'
import { OccurrenceSender } from '../schedule/occurrence-sender'
import {
  SCHEDULE_TRANSACTION_TIMEOUT_MS,
  ScheduleRunner
} from '../schedule/schedule-runner'
import { ScheduleStore } from '../schedule/schedule-store'
import { ScheduledMessages } from '../schedule/scheduled-messages'
import { assertMessageTypesConfigured } from '../serialization/assert-message-types-configured'
import { UnrestoredValueWarning } from '../serialization/unrestored-value-warning'
import { Transport, TransportMessage } from '../transport'
import { describeMessage } from '../transport/describe-message'
import { Milliseconds, serializeError, sleep } from '../util'
import { MAX_TIMER_MS } from '../util/max-timer-ms'
import { setTimeout } from '../util/node-builtins'
import { settleWithin } from '../util/settle-within'
import { Persistence, PersistenceNotConfigured } from '../workflow/persistence'
import {
  addPersistenceUser,
  removePersistenceUser
} from '../workflow/persistence/persistence-users'
import { WorkflowRegistry } from '../workflow/registry'
import { BusDependencies } from './bus-dependencies'
import { BusState } from './bus-state'
import { ClosePeriod } from './close-period'
import {
  BusShuttingDown,
  InvalidBusState,
  InvalidOperation,
  SendTimedOutAtShutdown
} from './error'
import { InterruptSignals } from './interrupt-signals'
import { MessageProcessor } from './message-processor'
import { ShutdownBudget } from './shutdown-budget'

/**
 * The least time between two reads of an application loop that both come back empty, so a transport that returns
 * straight away when it has no messages doesn't spin
 */
const EMPTY_QUEUE_SLEEP_MS = 500

/**
 * How much longer than `withShutdownTimeout()` the transport and persistence each get to close, once they're told that the
 * time is up
 */
const CLOSE_GRACE_MS: Milliseconds = 500

/**
 * How long after a signal stopped the bus it warns that it hasn't been disposed. It's under the 10 seconds `docker stop`
 * gives a process to end.
 */
const UNDISPOSED_WARNING_MS: Milliseconds = 5_000

/**
 * What a bus is constructed with, in the order of its constructor's parameters
 */
type BusInstanceArguments<TTransportMessage> = [
  transport: Transport<TTransportMessage>,
  concurrency: number,
  workflowRegistry: WorkflowRegistry,
  dependencies: BusDependencies,
  middlewarePipeline: MiddlewarePipeline,
  handlerRegistry: HandlerRegistry,
  container: ContainerAdapter | undefined,
  sendOnly: boolean,
  receiver: Receiver | undefined,
  messageHandlingContext: MessageHandlingContext,
  messageLifecycleContext: MessageLifecycleContext,
  recoverability: RecoverabilityPolicy,
  abandonedMessageLimit: number,
  maxLeaseRenewalMs: Milliseconds,
  shutdownTimeoutMs: Milliseconds | undefined,
  persistence: Persistence,
  delayedDelivery: DelayedDeliveryOptions & { dispatch: boolean },
  scheduler: boolean,
  outbox: boolean,
  schedules: Schedule[],
  unitOfWorkContext: UnitOfWorkContext,
  provisioning: Pick<
    BusProvisionerOptions,
    | 'autoProvision'
    | 'verifyResources'
    | 'verifySentMessages'
    | 'sentMessageNames'
    | 'requiresLeaseRenewal'
  >
]

/**
 * A bus built by `Bus.configure().build()`. It sends and publishes messages, and unless it's send-only, receives
 * them and dispatches them to handlers.
 */
export class BusInstance<TTransportMessage = {}> implements BusSender {
  private internalState: BusState = BusState.Stopped
  /**
   * The application loops of the last `start()`
   */
  private workers: Promise<void>[] = []
  /**
   * Aborted by `stop()`, to wake workers that are waiting to read again
   */
  private stopping = new AbortController()
  /**
   * The last time the bus was stopped
   */
  private lastStop: Promise<void> = Promise.resolve()
  private logger: Logger
  private isInitialized = false
  private readonly provisioner: BusProvisioner
  private readonly delayedDelivery: DelayedDelivery
  private readonly parkedMessages: ParkedMessages
  private readonly deadLetters: DeadLetters
  private readonly healthReporter: HealthReporter
  /**
   * Settles once every lifecycle step that was called has finished. It never rejects.
   */
  private lastStep: Promise<unknown> = Promise.resolve()
  /**
   * Counts the calls to `start()` and `stop()`, so that a step can tell if a later call replaces it
   */
  private startStopCalls = 0
  private isTransportStarted = false
  private isDisposed = false
  /**
   * Whether the bus has begun to close its connections. Until then `dispose()` waits for handlers, which may still send.
   */
  private isClosed = false
  private disposal: Promise<void> | undefined
  /**
   * The lease of each message the bus is handling right now
   */
  private readonly leases = new Map<TransportMessage<unknown>, MessageLease>()
  /**
   * The time the bus has to stop. Each `start()` has one of its own.
   */
  private shutdownBudget: ShutdownBudget
  private hasLoggedTimeout = false
  /**
   * How many calls of `transaction()` are running
   */
  private numTransactions = 0
  private readonly interruptSignals: InterruptSignals
  /**
   * Whether a signal told the bus to dispose itself
   */
  private isInterrupted = false
  private readonly outboxRunner: OutboxRunner
  private readonly messageSender: MessageSender
  private readonly messageSettler: MessageSettler<TTransportMessage>
  private readonly messageProcessor: MessageProcessor<TTransportMessage>
  private readonly batchReceiver: BatchReceiver<TTransportMessage> | undefined
  private readonly scheduledMessages: ScheduledMessages
  /**
   * Sends the messages of schedules, on a bus that has any
   */
  private readonly scheduleRunner: ScheduleRunner | undefined
  private hasReleasedPersistence = false
  /**
   * Whether the persistence is left to this bus to close, and it hasn't yet
   */
  private mustClosePersistence = false
  /**
   * The persistence, when the bus is configured with `withOutbox()`
   */
  private readonly outboxPersistence: OutboxPersistence | undefined

  // Private, so its parameters aren't in the public types. BusConfiguration calls create() instead.
  private constructor(
    private readonly transport: Transport<TTransportMessage>,
    private readonly concurrency: number,
    private readonly workflowRegistry: WorkflowRegistry,
    private readonly dependencies: BusDependencies,
    private readonly middlewarePipeline: MiddlewarePipeline,
    private readonly handlerRegistry: HandlerRegistry,
    private readonly container: ContainerAdapter | undefined,
    private readonly sendOnly: boolean,
    private readonly receiver: Receiver | undefined,
    private readonly messageHandlingContext: MessageHandlingContext,
    messageLifecycleContext: MessageLifecycleContext,
    recoverability: RecoverabilityPolicy,
    abandonedMessageLimit: number,
    maxLeaseRenewalMs: Milliseconds,
    private readonly shutdownTimeoutMs: Milliseconds | undefined,
    private readonly persistence: Persistence,
    delayedDelivery: DelayedDeliveryOptions & { dispatch: boolean },
    private readonly scheduler: boolean,
    outbox: boolean,
    schedules: Schedule[],
    unitOfWorkContext: UnitOfWorkContext,
    provisioning: Pick<
      BusProvisionerOptions,
      | 'autoProvision'
      | 'verifyResources'
      | 'verifySentMessages'
      | 'sentMessageNames'
      | 'requiresLeaseRenewal'
    >
  ) {
    this.logger = dependencies.loggerFactory('@node-ts/bus-core:service-bus')
    this.shutdownBudget = this.createShutdownBudget()
    const assertNotGivenUp = () => this.shutdownBudget.assertNotGivenUp()
    this.interruptSignals = new InterruptSignals(
      dependencies.interruptSignals,
      () => this.isInitialized && !sendOnly,
      (signal, applicationListens) =>
        this.interrupt(signal, applicationListens),
      signal => {
        // A process that only sends, such as an HTTP server, may still be answering requests
        if (!sendOnly) {
          // It doesn't wait for good for a broker that can't be reached, since no other bus has work to finish
          this.disposeOnInterrupt(signal, async () => this.dispose())
        }
      }
    )
    // build() has checked the persistence supports the outbox
    this.outboxPersistence =
      outbox && isOutboxPersistence(persistence) ? persistence : undefined
    addPersistenceUser(persistence)
    this.scheduledMessages = new ScheduledMessages(schedules)
    const hasSchedules = schedules.length > 0
    this.provisioner = new BusProvisioner(
      transport,
      persistence,
      workflowRegistry,
      handlerRegistry,
      container,
      dependencies.messageTypes,
      {
        sendOnly,
        scheduler,
        outbox: !!this.outboxPersistence || hasSchedules,
        handlesInTransactions: !!this.outboxPersistence,
        parking: delayedDelivery.parkAfterRefusals !== undefined,
        concurrency,
        ...provisioning
      },
      this.scheduledMessages,
      () => this.assertNotDisposed(),
      dependencies.settledMessages,
      this.logger
    )
    const transportSender = new TransportSender(
      transport,
      dependencies.messageSerializer
    )
    this.delayedDelivery = new DelayedDelivery(
      persistence,
      transportSender,
      dependencies,
      {
        ...delayedDelivery,
        canStart: this.canStart,
        outbox: outbox || hasSchedules,
        scheduler
      },
      this.logger
    )
    this.parkedMessages = new ParkedMessages(persistence, this.logger)
    this.deadLetters = new DeadLetters(transport, this.logger)
    this.healthReporter = new HealthReporter(
      transport,
      persistence,
      this.delayedDelivery,
      () => ({
        state: this.state,
        isInitialized: this.isInitialized,
        isDisposed: this.isDisposed,
        isClosed: this.isClosed
      }),
      this.leases,
      { canStart: this.canStart, scheduler, concurrency }
    )
    this.outboxRunner = new OutboxRunner(
      persistence,
      this.outboxPersistence,
      dependencies.serializer,
      transportSender,
      this.delayedDelivery,
      messageLifecycleContext,
      unitOfWorkContext,
      assertNotGivenUp,
      this.logger
    )
    const unrestoredValueWarning = new UnrestoredValueWarning(
      dependencies,
      this.logger
    )
    const createMessageSender = (outboxRunner: OutboxRunner) =>
      new MessageSender(
        transport,
        middlewarePipeline,
        messageHandlingContext,
        this.leases,
        this.delayedDelivery,
        outboxRunner,
        transportSender,
        async (send, messageName) =>
          this.shutdownBudget.limit(
            send,
            () => new SendTimedOutAtShutdown(messageName, shutdownTimeoutMs!)
          ),
        unrestoredValueWarning,
        !sendOnly && !scheduler,
        dependencies.settledMessages,
        this.logger
      )
    this.messageSender = createMessageSender(this.outboxRunner)
    if (hasSchedules && isOutboxPersistence(persistence)) {
      const store = new ScheduleStore(persistence, transport.endpointName)
      // Apart from the bus' own, which only uses transactions with withOutbox()
      const scheduleOutboxRunner = new OutboxRunner(
        persistence,
        persistence,
        dependencies.serializer,
        transportSender,
        this.delayedDelivery,
        messageLifecycleContext,
        unitOfWorkContext,
        assertNotGivenUp,
        this.logger,
        SCHEDULE_TRANSACTION_TIMEOUT_MS
      )
      this.scheduleRunner = new ScheduleRunner(
        schedules,
        persistence,
        store,
        new OccurrenceSender(
          transport.endpointName,
          store,
          this.scheduledMessages,
          scheduleOutboxRunner,
          createMessageSender(scheduleOutboxRunner),
          dependencies.workInProgress,
          assertNotGivenUp
        ),
        dependencies.workInProgress,
        dependencies.loggerFactory('@node-ts/bus-core:schedule-runner')
      )
    }
    this.messageSettler = new MessageSettler(
      transport,
      recoverability,
      messageHandlingContext,
      messageLifecycleContext,
      !!receiver,
      dependencies.settledMessages,
      this.logger
    )
    const handlerDispatcher = new HandlerDispatcher(
      dependencies,
      transport,
      middlewarePipeline,
      this.messageSender,
      this.messageSettler,
      this.outboxRunner,
      unitOfWorkContext,
      this.leases,
      dependencies.settledMessages,
      this.logger
    )
    this.messageProcessor = new MessageProcessor(
      messageHandlingContext,
      messageLifecycleContext,
      middlewarePipeline,
      handlerDispatcher,
      this.messageSettler,
      new AbandonedMessageGuard(
        abandonedMessageLimit,
        concurrency,
        // A receiver's host decides when it passes a message on again
        !!transport.setAside && !receiver,
        DEFAULT_ISOLATION_TIMINGS
      ),
      this.leases,
      message => {
        const lease = new MessageLease(
          message,
          // A receiver's host holds its messages
          receiver ? undefined : transport,
          maxLeaseRenewalMs,
          this.logger
        )
        if (this.shutdownBudget.isEnding) {
          lease.abort(new BusShuttingDown())
        }
        return lease
      },
      assertNotGivenUp,
      !!receiver,
      dependencies.settledMessages,
      this.logger
    )
    this.batchReceiver =
      receiver &&
      new BatchReceiver(
        receiver,
        dependencies.messageSerializer,
        transport,
        this.messageProcessor,
        concurrency,
        this.logger
      )
  }

  /**
   * Constructs a bus for `BusConfiguration.build()`, which calls it as `BusInstance['create']`: TypeScript allows
   * that for a private member and still checks the arguments
   */
  private static create<TTransportMessage>(
    ...args: BusInstanceArguments<TTransportMessage>
  ): BusInstance<TTransportMessage> {
    return new BusInstance(...args)
  }

  /**
   * Receive one or more messages to dispatch directly to handlers. This can only be called when a Receiver
   * has been configured using Bus.configure().withReceiver()
   *
   * A message that fails is settled by the recoverability policy, as when the bus polls the transport. When it's
   * retried, it's returned to the transport with the policy's delay (on SQS, its visibility is changed) and reported
   * to the host as failed. When it's dead-lettered, it's moved to the dead letter queue with `transport.fail()` and
   * reported as handled, so the host deletes it from the source queue.
   * @param message The message, or batch of messages, received by the host (e.g. a Lambda event)
   * @returns Nothing, unless the receiver implements `toReceiveResult`, in which case its result is returned
   * @throws InvalidOperation if no Receiver has been configured, `initialize()` hasn't finished, or the bus has been
   * disposed
   * @throws the handling error of a message that's being retried, unless the receiver implements `toReceiveResult`
   * @throws ReceivedMessageReturnedToQueue if a handler called `returnMessage()` and the message is being retried,
   * unless the receiver implements `toReceiveResult`, which then gets it as a failure
   * @throws the transport's error if a message couldn't be dead-lettered, so the host retries it
   * @example
   * // Receiver that reports partial batch failures
   * const response = await bus.receive<SQSBatchResponse>(event)
   */
  async receive<TReceiveResult = void>(
    message: unknown
  ): Promise<TReceiveResult> {
    if (!this.batchReceiver) {
      throw new InvalidOperation(
        'Cannot use handler when a Receiver is not set. Use Bus.configure().withReceiver() to set a Receiver.'
      )
    }
    this.assertInitialized('receiving')
    const { batchReceiver } = this
    return this.dependencies.workInProgress.runBusWork(async () =>
      batchReceiver.receive<TReceiveResult>(message)
    )
  }

  /**
   * Initializes the bus with the provided configuration. This must be called before `.start()`
   *
   * It connects the transport and persistence, and checks that the queues, topics, subscriptions, tables and
   * indexes the bus needs exist, without creating anything. Provision them first with `bus provision` from
   * @node-ts/bus-cli or `bus.provision()`, or configure the bus with `withAutoProvision()` to provision them here.
   *
   * If it rejects, such as when the broker can't be reached, it can be called again.
   * @throws InvalidOperation if the bus has already been initialized, or has been disposed
   * @throws WorkflowNameAlreadyRegistered if the states of two workflows have the same `$name`
   * @throws WorkflowStateNameNotField if the `$name` of a workflow's state isn't a field, such as a getter
   * @throws WorkflowKeyMisconfigured if the mappings of a workflow's `startedBy` handlers can't be used
   * @throws WorkflowKeysNotSupported if a workflow's `startedBy` has a mapping, and the persistence can't keep its key
   * unique
   * @throws MessageTypesMissing if `withMessageTypes()` was called and the bus receives messages, but a handled message
   * or a workflow state has no entry in the message types passed to it
   * @throws ContainerRegistrationsMissing if the container's `isRegistered` says it can't resolve a class handler or
   * class workflow, before anything is connected or provisioned
   * @throws ResourcesNotProvisioned if something the bus needs doesn't exist, unless it's configured with
   * `withAutoProvision()` or `withResourceVerification(false)`
   * @throws MessageTopicVerificationNotSupported if `withResourceVerification({ sentMessages: true })` was called, or the bus
   * has schedules, and the transport can't check the topics of messages
   * @throws ScheduledMessageInvalid if the function of a schedule throws, or the transport would refuse its message
   */
  async initialize(): Promise<void> {
    await this.inTurn(async () => {
      try {
        await this.initializeOnce()
      } catch (error) {
        if (!this.isInitialized) {
          this.interruptSignals.close()
        }
        throw error
      }
    })
  }

  private async initializeOnce(): Promise<void> {
    this.logger.debug('Initializing bus')

    this.assertNotDisposed()
    if (this.isInitialized) {
      throw new InvalidOperation('Bus has already been initialized')
    }
    this.interruptSignals.listen()

    await this.provisioner.registerWorkflows()
    if (!this.sendOnly) {
      if (this.dependencies.hasMessageTypes) {
        assertMessageTypesConfigured(
          this.dependencies.messageTypes,
          this.handlerRegistry,
          this.workflowRegistry
        )
      }
      await assertContainerResolvesClasses(
        this.container,
        this.handlerRegistry,
        this.workflowRegistry
      )
    }
    if (this.scheduler && !this.delayedDelivery.canDispatch) {
      throw new DelayedDeliveryNotSupported(this.persistence.constructor.name)
    }
    this.delayedDelivery.assertParkingIsPossible()
    this.scheduledMessages.assertSendable(this.transport)

    await this.provisioner.initializeResources()
    if (!this.isInterrupted) {
      this.assertNotDisposed()
    }

    this.delayedDelivery.warnIfOutboxIsNeverDispatched()
    this.isInitialized = true
    this.logger.debug('Bus initialized', {
      sendOnly: this.sendOnly,
      registeredMessages: this.handlerRegistry.getMessageNames()
    })
  }

  /**
   * Creates everything the bus needs on its transport and persistence, such as its queue, dead letter queue, a
   * topic or exchange for each message, its subscriptions, tables and indexes. It's worked out from the bus'
   * handlers, workflows, custom handlers, message types and `withSentMessages()`, and is idempotent, so it can run on
   * every deploy.
   *
   * Run it with deploy credentials, usually through `bus provision` from @node-ts/bus-cli, so the service itself
   * runs without permission to create anything. It doesn't initialize or start the bus, so call `dispose()` when
   * it's done.
   * @param options with `dryRun`, only works out the plan, without connecting to anything or changing anything
   * @returns what each transport or persistence that provisions anything provisions, and the permissions it needs
   * at runtime
   * @throws InvalidOperation if the bus has been disposed
   * @throws WorkflowNameAlreadyRegistered if the states of two workflows have the same `$name`
   * @throws WorkflowStateNameNotField if the `$name` of a workflow's state isn't a field, such as a getter
   * @throws WorkflowKeyMisconfigured if the mappings of a workflow's `startedBy` handlers can't be used
   * @throws WorkflowKeysNotSupported if a workflow's `startedBy` has a mapping, and the persistence can't keep its key
   * unique
   * @throws ScheduledMessageInvalid if the function of a schedule throws
   * @throws the transport's or persistence's own error if it can't create something, such as when a permission
   * is missing
   * @example
   * const bus = Bus.configure().withTransport(transport).withHandler(orderPlacedHandler).build()
   * try {
   *   await bus.provision()
   * } finally {
   *   await bus.dispose()
   * }
   */
  async provision(options: ProvisionOptions = {}): Promise<ProvisioningPlan[]> {
    return this.inTurn(async () => {
      this.assertNotDisposed()
      return this.provisioner.provision(options)
    })
  }

  /**
   * Gets the `$name` of every message that `provision()` creates a topic or exchange for: those the bus handles, has
   * message types for, lists with `withSentMessages()` or sends on a schedule. `bus provision` from @node-ts/bus-cli compares them with what the
   * bus' code sends. Like `provision()`, it works without `initialize()`, and it connects to nothing.
   * @returns the names, or `undefined` if the bus doesn't have to know what it sends: its transport has no topic or
   * exchange for each message, it's a scheduler, or it's configured with `withAutoProvision()`, which creates them as
   * they're first sent to
   * @throws InvalidOperation if the bus has been disposed
   */
  async getProvisionedMessageNames(): Promise<string[] | undefined> {
    return this.inTurn(async () => {
      this.assertNotDisposed()
      return this.provisioner.getProvisionedMessageNames()
    })
  }

  /**
   * Finds what the bus' transport has on the broker that its configuration no longer needs, such as a subscription
   * or binding of its queue to the topic or exchange of a message it stopped handling, and with `apply`, removes it.
   * Only what's attached to the bus' own queue is considered, never another service's, and no topic, exchange or
   * queue is ever deleted. It's worked out from the bus' handlers, workflows and custom handlers, so build the bus
   * with the version and exactly the environment the service runs with: an older version removes what a newer one added.
   * A subscription or binding made by hand with default settings
   * can't be told apart from the bus' own: name it in `keep`.
   *
   * Run it with deploy credentials once a new version of a service is rolled out, since the old version still needs
   * what it handled until then, usually through `bus prune` from @node-ts/bus-cli. Provisioning the old version
   * again restores what was removed. It doesn't initialize or start the bus, so call `dispose()` when it's done.
   * @param options with `apply`, removes what's found, with `only`, removes only what's in it (what an earlier
   * `prune()` returned and someone approved), with `keep`, leaves the topics or exchanges it names, with
   * `allowEmpty`, prunes a bus that handles nothing, with `allowCustomHandlersWithoutTopic`, prunes a bus with a
   * custom handler that has no `topicIdentifier`, and with `allowMissing`, prunes a bus whose own subscriptions or
   * bindings aren't all there
   * @returns what each transport that prunes found and removed. It's empty when the transport doesn't implement
   * `prune()`.
   * @throws InvalidOperation if the bus has been disposed
   * @throws PruneRefused if the bus is send-only or a scheduler, handles no message through a topic or exchange and
   * `allowEmpty` isn't set, or has a custom handler without a `topicIdentifier` and
   * `allowCustomHandlersWithoutTopic` isn't set
   * @throws PruneResourcesMissing if a subscription or binding in `keep` is missing, or one the bus needs is and
   * `allowMissing` isn't set, before anything is removed
   * @throws PruneIncomplete if some of what was found couldn't be removed, with what was removed and what failed
   * @throws the transport's own error if it can't list what to remove, such as when a permission is missing
   * @example
   * const bus = Bus.configure().withTransport(transport).withHandler(orderPlacedHandler).build()
   * try {
   *   const [plan] = await bus.prune()
   *   console.log(plan?.resources)
   * } finally {
   *   await bus.dispose()
   * }
   */
  async prune(options: PruneOptions = {}): Promise<PruningPlan[]> {
    return this.inTurn(async () => {
      this.assertNotDisposed()
      return this.provisioner.prune(options)
    })
  }

  /**
   * Reads the stored messages that are parked: those the transport refused as often as
   * `withDelayedDelivery({ parkAfterRefusals })` allows, which are kept, but not sent until they're replayed. They're all
   * those in the bus' persistence, whichever bus stored or parked them.
   *
   * Like `provision()`, it works without `initialize()`, and it never connects the transport. `bus failed list` from
   * @node-ts/bus-cli prints the same.
   * @param options which parked messages to return, up to 100 of any by default
   * @returns the parked messages, ordered by `id`, with their last error. Their bodies, attributes and the addresses of
   * replies are left out.
   * @throws ParkingNotSupported if the persistence can't park messages
   * @throws ParkedMessagesOptionsInvalid if `limit` isn't a whole number of 1 or more
   * @throws ResourcesNotProvisioned if the persistence was provisioned by a version that couldn't park messages
   * @throws InvalidOperation if the bus has been disposed
   * @example
   * const [parked] = await bus.listParkedMessages({ messageName: 'my-app/charge-card' })
   * console.log(parked?.error.message)
   */
  async listParkedMessages(
    options: ListParkedMessagesOptions = {}
  ): Promise<ParkedOutgoingMessage[]> {
    return this.onParkedMessages(async parked => parked.list(options))
  }

  /**
   * Makes parked messages due again, once what kept them from being sent is fixed. A started bus that uses the
   * persistence sends them on its next check, within about a second, as they were stored. One that's still refused is
   * parked again after as many refusals as before.
   * @param selection the ids of the messages, 100 at most
   * @returns the ids of those that were parked and now aren't. The others are left alone.
   * @throws ParkingNotSupported if the persistence can't park messages
   * @throws ParkedMessagesOptionsInvalid if there are more than 100 ids
   * @throws ResourcesNotProvisioned if the persistence was provisioned by a version that couldn't park messages
   * @throws InvalidOperation if the bus has been disposed
   */
  async replayParkedMessages(
    selection: ParkedMessagesSelection
  ): Promise<string[]> {
    return this.onParkedMessages(async parked => parked.replay(selection))
  }

  /**
   * Deletes parked messages without sending them. A workflow whose timeout is removed never gets it.
   * @param selection the ids of the messages, 100 at most
   * @returns the ids of those that were parked and are now deleted. The others are left alone.
   * @throws ParkingNotSupported if the persistence can't park messages
   * @throws ParkedMessagesOptionsInvalid if there are more than 100 ids
   * @throws ResourcesNotProvisioned if the persistence was provisioned by a version that couldn't park messages
   * @throws InvalidOperation if the bus has been disposed
   */
  async removeParkedMessages(
    selection: ParkedMessagesSelection
  ): Promise<string[]> {
    return this.onParkedMessages(async parked => parked.remove(selection))
  }

  /**
   * Reads the dead letters of this bus' service: the messages it received and couldn't handle. Several services can share
   * a dead letter queue. Those of the others are only counted, and never changed.
   *
   * Like `provision()`, it works without `initialize()`: it connects the transport, but never the persistence, and doesn't
   * start receiving. `bus failed list --source dead-letters` from @node-ts/bus-cli prints the same.
   *
   * RabbitMQ and SQS can't show a message without taking it. While this reads, nobody else sees the dead letters, and on
   * RabbitMQ their order can change. So don't call it often: watch a metric of the broker instead.
   * @param options which dead letters to return, up to 100 of any by default
   * @returns the dead letters, whether there are more, and how many others there are
   * @throws DeadLettersNotSupported if the transport can't read its dead letters
   * @throws DeadLettersOptionsInvalid if `limit` isn't a whole number of 1 or more, or a time isn't a valid `Date`
   * @throws InvalidOperation if the bus is send-only or a scheduler, or has been disposed
   * @throws the transport's own error, such as when a permission is missing, or looking could delete dead letters
   * @example
   * const { deadLetters } = await bus.listDeadLetters({ messageName: 'my-app/charge-card' })
   * console.log(deadLetters[0]?.error?.name)
   */
  async listDeadLetters(
    options: ListDeadLettersOptions = {}
  ): Promise<DeadLetterList> {
    return this.onDeadLetters(async deadLetters => deadLetters.list(options))
  }

  /**
   * Puts dead letters of this bus' service back in its own queue, once what made them fail is fixed. Each keeps its
   * `messageId` and attributes, and gets all its attempts again. A started bus of the service handles them.
   *
   * They're replayed one at a time, and the copy is stored before the dead letter is removed. So if this is stopped part
   * way, none is lost, and at most one is in both places. If RabbitMQ itself crashes, those it just removed can come back.
   * @param selection the ids of the dead letters, 1,000 at most
   * @returns the ids of those it replayed, those it didn't find, and whether there may be some that it couldn't see
   * @throws DeadLettersIncomplete if it failed after some were replayed, or with one in doubt
   * @throws EndpointNotFound if the service's queue doesn't exist
   * @throws DeadLettersNotSupported if the transport can't read its dead letters
   * @throws DeadLettersOptionsInvalid if there are more than 1,000 ids
   * @throws InvalidOperation if the bus is send-only or a scheduler, or has been disposed
   * @example
   * const { deadLetters } = await bus.listDeadLetters()
   * await bus.replayDeadLetters({ ids: deadLetters.map(({ id }) => id) })
   */
  async replayDeadLetters(
    selection: DeadLettersSelection
  ): Promise<DeadLettersChange> {
    return this.onDeadLetters(async deadLetters =>
      deadLetters.replay(selection)
    )
  }

  /**
   * Deletes dead letters of this bus' service for good
   * @param selection the ids of the dead letters, 1,000 at most
   * @returns the ids of those it deleted, those it didn't find, and whether there may be some that it couldn't see
   * @throws DeadLettersIncomplete if it failed after some were removed, or with one in doubt
   * @throws DeadLettersNotSupported if the transport can't read its dead letters
   * @throws DeadLettersOptionsInvalid if there are more than 1,000 ids
   * @throws InvalidOperation if the bus is send-only or a scheduler, or has been disposed
   */
  async removeDeadLetters(
    selection: DeadLettersSelection
  ): Promise<DeadLettersChange> {
    return this.onDeadLetters(async deadLetters =>
      deadLetters.remove(selection)
    )
  }

  /**
   * Publishes an event to the transport.
   *
   * The outgoing middleware runs first. Then, when called from inside a handler, the event is buffered and only
   * published once every handler of the message resolves, and is dropped if any of them fails. With `withOutbox()`,
   * it's stored in the message's transaction and published once that's committed. Anywhere else (outside a handler,
   * in incoming middleware, or after the handlers have already resolved) it's published straight away.
   *
   * With `deliverAfter` or `deliverAt`, the event is stored in the persistence instead of being published, and a
   * started bus that uses the same persistence publishes it once it's due. Inside a handler it's only stored once
   * the handlers resolve.
   * @param event An event to publish
   * @param options A set of attributes to attach to the outgoing message when published, and when to publish it. A
   * new `messageId` and `sentAt` are set unless given, and so is this bus' return address (`replyTo`) unless it's
   * send-only or a scheduler. Pass `replyTo: undefined` to leave the return address out.
   * @throws InvalidOperation if `initialize()` hasn't finished, or the bus has been disposed
   * @throws DelayedDeliveryNotSupported if `deliverAfter` or `deliverAt` is given and the persistence can't store
   * messages to send later
   * @throws InvalidDeliveryOptions if `deliverAfter` or `deliverAt` isn't a usable time, or both are given
   * @throws MessageNameMismatch if the static `NAME` of the message's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @throws MessageNotSendable if the transport's broker would refuse the event, in which case nothing is stored or
   * sent. In a handler, or the work of a `transaction()`, it doesn't reject. The message being handled, or the
   * `transaction()`, fails with the error instead, once the work has finished.
   * @throws the error of an outgoing middleware that throws, in which case nothing is buffered
   * @example
   * await bus.publish(TrialEnded({ accountId }), { deliverAt: trialEndsAt })
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    options: SendOptions = {}
  ): Promise<void> {
    this.assertInitialized('publishing')
    await this.messageSender.publish(event, options)
  }

  /**
   * Sends a command to the transport.
   *
   * The outgoing middleware runs first. Then, when called from inside a handler, the command is buffered and only
   * sent once every handler of the message resolves, and is dropped if any of them fails. With `withOutbox()`, it's
   * stored in the message's transaction and sent once that's committed. Anywhere else (outside a handler, in
   * incoming middleware, or after the handlers have already resolved) it's sent straight away.
   *
   * With `deliverAfter` or `deliverAt`, the command is stored in the persistence instead of being sent, and a
   * started bus that uses the same persistence sends it once it's due. Inside a handler it's only stored once the
   * handlers resolve.
   * @param command A command to send
   * @param options A set of attributes to attach to the outgoing message when sent, and when to send it. A new
   * `messageId` and `sentAt` are set unless given, and so is this bus' return address (`replyTo`) unless it's
   * send-only or a scheduler. Pass `replyTo: undefined` to leave the return address out.
   * @throws InvalidOperation if `initialize()` hasn't finished, or the bus has been disposed
   * @throws DelayedDeliveryNotSupported if `deliverAfter` or `deliverAt` is given and the persistence can't store
   * messages to send later
   * @throws InvalidDeliveryOptions if `deliverAfter` or `deliverAt` isn't a usable time, or both are given
   * @throws MessageNameMismatch if the static `NAME` of the message's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @throws MessageNotSendable if the transport's broker would refuse the command, in which case nothing is stored or
   * sent. In a handler, or the work of a `transaction()`, it doesn't reject. The message being handled, or the
   * `transaction()`, fails with the error instead, once the work has finished.
   * @throws the error of an outgoing middleware that throws, in which case nothing is buffered
   * @example
   * await bus.send(ChargeCard({ orderId }), { deliverAfter: 30_000 })
   */
  async send<TCommand extends Command>(
    command: TCommand,
    options: SendOptions = {}
  ): Promise<void> {
    this.assertInitialized('sending')
    await this.messageSender.send(command, options)
  }

  /**
   * Instructs the bus that the message being handled can never succeed, so once handling finishes it's moved to the
   * dead letter queue with its failure metadata instead of being deleted or retried, even if a handler then throws.
   * The recoverability policy isn't consulted. Code after the call keeps running, but the messages the handler sends
   * are dropped and a workflow handler's state changes aren't saved, as when a handler throws.
   * @throws FailMessageOutsideHandlingContext if called outside a message handling context of this bus, including
   * while another bus is handling a message
   */
  async failMessage(): Promise<void> {
    await this.messageSettler.failMessage()
  }

  /**
   * Instructs that the message being handled should be returned to the queue for retry once handling finishes,
   * without failing the handler. It counts as a failed attempt: the recoverability policy decides the delay, and
   * dead-letters the message once it's out of attempts. The messages the handler sends are dropped and a workflow
   * handler's state changes aren't saved, since the message will be handled again. When the message came from a
   * Receiver, it's also reported to the receiver host as failed so the host doesn't delete it.
   * @throws ReturnMessageOutsideHandlingContext if called outside a message handling context of this bus,
   * including while another bus is handling a message
   */
  async returnMessage(): Promise<void> {
    await this.messageSettler.returnMessage()
  }

  /**
   * Runs work in a transaction of the bus' persistence, such as when an HTTP API saves an order and publishes
   * `OrderPlaced`. The messages it sends and publishes through its context are stored in the transaction and only sent
   * once it's committed, so they're sent if, and only if, the work's changes are kept. To save your own data in the
   * same transaction, read it from the context with the persistence's accessor, such as `postgresTransaction(ctx)`.
   *
   * Called from inside a handler, or from the work of another `transaction()`, the work joins the transaction that's
   * already running, and is committed or rolled back with it. If the work throws, that transaction is rolled back
   * even if the error is caught, and the message being handled fails with `TransactionRolledBack`.
   *
   * The work can also call `failTransaction()` on its context, to have the transaction rolled back even if it resolves.
   *
   * Once the transaction is committed, a message that fails to send stays in the persistence, and a started bus that
   * uses it sends it, so the call still resolves.
   * @param work what to run in the transaction, given a context to send and publish from
   * @returns what the work returns, once the transaction is committed
   * @throws OutboxNotEnabled if the bus wasn't configured with `withOutbox()`
   * @throws InvalidOperation if the bus hasn't been initialized, or has been disposed
   * @throws the error the work throws, once the transaction has been rolled back
   * @throws TransactionRolledBack if the work resolved, but the transaction was rolled back: `failTransaction()` was called,
   * work that joined it threw, or a statement in it failed
   * @throws ShutdownTimeoutPassed with `withShutdownTimeout()`, if the work ends after `dispose()` stopped waiting for it, or
   * began after `stop()` and doesn't end in time. Nothing it did is kept or sent.
   * @throws TransactionOutcomeUnknown with `withShutdownTimeout()`, if the time was up while the transaction was being
   * committed. It may have been kept, and its messages sent.
   * @throws MessageNotSendable if the transport's broker would refuse a message the work sent, once the work has finished
   * and the transaction has been rolled back
   * @throws the persistence's error if the transaction can't be begun or committed. Nothing was kept or sent then, unless
   * the connection was lost while it was being committed: the database may have done that without the bus knowing.
   * @example
   * app.post('/orders', async (request, response) => {
   *   await bus.transaction(async ctx => {
   *     await postgresTransaction(ctx).query('insert into orders (id) values ($1)', [request.body.orderId])
   *     await ctx.publish(OrderPlaced({ orderId: request.body.orderId }))
   *   })
   *   response.sendStatus(201)
   * })
   */
  async transaction<TResult>(
    work: (context: TransactionContext) => Promise<TResult>
  ): Promise<TResult> {
    if (!this.outboxPersistence) {
      throw new OutboxNotEnabled()
    }
    this.assertInitialized('running a transaction')
    const { workInProgress } = this.dependencies
    return this.shutdownBudget.limitTransaction(
      async (assertNotLate, beginFlush) => {
        this.numTransactions++
        try {
          return await workInProgress.runBusWork(async () =>
            this.outboxRunner.runInTransaction(async outbox => {
              // The database may only have begun the transaction once this had rejected
              assertNotLate()
              return workInProgress.runUserCode(async () =>
                work(this.createTransactionContext(outbox))
              )
            }, beginFlush)
          )
        } finally {
          this.numTransactions--
        }
      },
      // Part of what the bus waits for already
      !!this.messageHandlingContext.get() || !!this.outboxRunner.current()
    )
  }

  /**
   * Gets the message this bus is handling in the current async stack, such as from middleware or code called by a
   * handler. Handlers get the same details from their handler context.
   * @returns the transport message being handled, or `undefined` outside a message handling context of this bus,
   * including while another bus is handling a message
   */
  getHandlingContext(): TransportMessage<unknown> | undefined {
    return this.messageHandlingContext.get()
  }

  /**
   * Instructs the bus to start reading messages from the underlying service queue
   * and dispatching to message handlers. It also starts sending the messages in its persistence that were sent with
   * `deliverAfter` or `deliverAt`, by this bus or any other that uses the same persistence, once they're due, and those of
   * its schedules.
   *
   * While the bus is stopping, it waits for that before it starts again. If it rejects, it can be called again. Once a
   * signal has told the bus to shut down, it resolves without starting.
   * @throws InvalidOperation if the bus is configured to be send-only
   * @throws InvalidOperation if the bus has not been initialized
   * @throws InvalidOperation if the bus has a receiver set
   * @throws InvalidOperation if the bus has been disposed
   * @throws InvalidBusState if the bus is already started or in a starting state
   * @throws the persistence's error, or `ScheduleStoreTimedOut` if it doesn't answer, if the bus has schedules and they can't
   * be read or saved. It hasn't read a message then.
   * @throws MiddlewareRunNotCalled if the `background` function of a middleware didn't call `run()`
   */
  async start(): Promise<void> {
    if (this.isInterrupted) {
      // Rejecting could end the process while another bus finishes its messages
      this.logger.info('Bus not started, since a signal told it to shut down')
      return
    }
    this.assertNotDisposed()
    if (this.sendOnly) {
      throw new InvalidOperation('Cannot start a send-only bus')
    }
    this.assertInitialized('starting')
    if (this.receiver) {
      throw new InvalidOperation(
        'Cannot start a bus with a Receiver. Pass incoming messages for dispatch by invoking bus.receive()'
      )
    }
    const startedStates = [BusState.Started, BusState.Starting]
    if (startedStates.includes(this.state)) {
      throw new InvalidBusState(
        'Bus must be stopped before it can be started',
        this.state,
        [BusState.Stopped, BusState.Stopping]
      )
    }
    this.internalState = BusState.Starting
    // It stopped listening if a signal stopped it before
    this.interruptSignals.listen()
    const call = ++this.startStopCalls
    await this.inTurn(async () => this.startTransportAndWorkers(call))
  }

  /**
   * Stops a bus that has been started by `.start()`. This will wait for all running workers to complete
   * their current message handling contexts before returning. A `start()` that hasn't finished yet is stopped once it has,
   * and one that waits for an earlier `stop()` is cancelled.
   *
   * Like `dispose()`, it waits for your code for as long as it takes, and then gives the broker and database 25 seconds
   * to answer. With `withShutdownTimeout()`, all of that has to be done in that time. Once it's up, it logs an error and
   * resolves, with the bus still `stopping`. It closes nothing, so what's still running can finish and is kept. A `start()`
   * then waits for that.
   *
   * If the bus is already stopping, such as because a signal arrived, it waits for that. If it's stopped, or was never
   * started, there's nothing to do.
   * @throws the error of the transport if it fails to stop
   */
  async stop(): Promise<void> {
    // Even if there's nothing to stop, since what the application sends from now on is limited too
    this.shutdownBudget.begin()
    if (this.state === BusState.Stopped) {
      return
    }
    const closePeriod = this.beginClosePeriod()
    try {
      await this.waitFor(
        this.state === BusState.Stopping ? this.lastStop : this.stopInTurn(),
        closePeriod
      )
    } finally {
      closePeriod.end()
    }
  }

  /**
   * Stops and disposes all resources allocated to the bus, as well as removing
   * all handler registrations.
   *
   * The bus instance can not be used after this has been called. It first waits for whatever is in progress, such as an
   * `initialize()`, which then rejects, and stops the bus if it's started.
   *
   * Then it waits for your code that had begun when it was called (handlers, middleware and the work of a
   * `transaction()`), however long that takes. Once none of it is running, the broker and database have 25 seconds to
   * answer, or the bus closes their connections anyway. The messages it was settling are logged, and delivered again. It
   * doesn't wait for a `transaction()` or `receive()` that's called later.
   *
   * With `withShutdownTimeout()`, it closes the connections once that time is up, even while your code is running. What that
   * code still saves and sends is dropped, and its messages are delivered again. That relies on the transport and
   * persistence to stop waiting when they're told to, as the bus' own do. One that doesn't is left behind.
   *
   * Don't await it inside a handler or middleware, which it waits for.
   *
   * Calling it again returns the same promise, or tries again if it rejected.
   * @throws the error of the transport or persistence if closing it fails, once it has tried to close both
   */
  async dispose(): Promise<void> {
    this.disposal ??= this.disposeOnce().catch((error: unknown) => {
      this.disposal = undefined
      throw error
    })
    return this.disposal
  }

  private async disposeOnce(): Promise<void> {
    this.logger.info('Disposing bus instance...')
    this.isDisposed = true
    const closePeriod = this.beginClosePeriod()
    if ([BusState.Started, BusState.Starting].includes(this.state)) {
      // Waited for as the last step. What's open is closed even if it can't be stopped.
      this.stopInTurn().catch(error =>
        this.logger.error('Failed to stop the bus before disposing it', {
          error: serializeError(error)
        })
      )
    }
    try {
      const isDone = await this.waitFor(
        Promise.all([this.lastStep, closePeriod.workEnded]),
        closePeriod
      )
      if (!isDone) {
        this.giveUp()
      }
      this.isClosed = true
      try {
        await this.closeInTime(async () =>
          this.transport.dispose?.({ signal: closePeriod.signal })
        )
      } finally {
        await this.closeInTime(async () =>
          this.disposePersistence(closePeriod.signal)
        )
      }
    } finally {
      closePeriod.end()
      this.interruptSignals.close()
    }
    this.dependencies.handlerRegistry.reset()
    this.logger.info('Bus instance disposed')
  }

  private createShutdownBudget(): ShutdownBudget {
    return new ShutdownBudget(this.shutdownTimeoutMs, () =>
      this.leases.forEach(lease => lease.abort(new BusShuttingDown()))
    )
  }

  private beginClosePeriod(): ClosePeriod {
    return new ClosePeriod(
      this.dependencies.workInProgress,
      this.shutdownBudget
    )
  }

  /**
   * Waits for work, unless the time is up first, which it logs
   * @returns whether the work was done in time
   */
  private async waitFor(
    work: Promise<unknown>,
    closePeriod: ClosePeriod
  ): Promise<boolean> {
    if (await closePeriod.allows(work)) {
      return true
    }
    const unsettledMessages = [...this.leases.keys()].map(describeMessage)
    if (!closePeriod.isUserCodeRunning) {
      this.logger.error(
        'The broker or database did not answer in time, so the bus stops waiting for it. The messages it was still settling are delivered again if it never does',
        { unsettledMessages }
      )
    } else if (!this.hasLoggedTimeout) {
      // Once, since a dispose() that follows a stop() gives up for the same reason
      this.hasLoggedTimeout = true
      this.logger.error(
        "Handlers, middleware or the work of a transaction() didn't end in the time set with withShutdownTimeout(), so the bus stops waiting for them. Once it's disposed, nothing they still do is saved or sent, and their messages are delivered again. Have handlers stop on ctx.signal, or raise the time, and the time your platform gives the process to end.",
        {
          unsettledMessages,
          numTransactions: this.numTransactions,
          shutdownTimeoutMs: this.shutdownTimeoutMs
        }
      )
    }
    return false
  }

  /**
   * Leaves what's still in progress behind, before the connections it uses are closed
   */
  private giveUp(): void {
    this.shutdownBudget.giveUp()
    // With a connection pool of the application's own, they would still be renewed
    this.leases.forEach(lease => lease.stop())
    this.dependencies.settledMessages.giveUp()
  }

  /**
   * Closes a transport or persistence, which is told when to stop waiting. With `withShutdownTimeout()`, one that then still
   * waits is left behind, such as RabbitMQ's while the broker blocks what was sent.
   */
  private async closeInTime(close: () => Promise<void>): Promise<void> {
    if (!this.shutdownBudget.isLimited) {
      await close()
      return
    }
    const { inTime } = await settleWithin(
      close,
      Math.min(
        Math.max(this.shutdownBudget.leftMs, 0) + CLOSE_GRACE_MS,
        MAX_TIMER_MS
      )
    )
    if (!inTime) {
      this.logger.error(
        "The transport or persistence didn't close in the time set with withShutdownTimeout(), so the bus stops waiting for it. Messages that were sent and not confirmed yet may be lost.",
        { shutdownTimeoutMs: this.shutdownTimeoutMs }
      )
    }
  }

  /**
   * Disposes the persistence, unless another bus still uses it
   */
  private async disposePersistence(signal: AbortSignal): Promise<void> {
    // Disposing a bus twice mustn't count it twice, or a persistence another bus uses would be disposed
    if (!this.hasReleasedPersistence) {
      this.hasReleasedPersistence = true
      const remainingUsers = removePersistenceUser(this.persistence)
      this.mustClosePersistence = remainingUsers === 0
      if (remainingUsers > 0) {
        this.logger.debug(
          'Persistence is still used by another bus, so it will not be disposed',
          { remainingUsers }
        )
      }
    }
    if (!this.mustClosePersistence) {
      return
    }
    try {
      await this.persistence.dispose?.({ signal })
    } catch (error) {
      if (!(error instanceof PersistenceNotConfigured)) {
        throw error
      }
    }
    this.mustClosePersistence = false
  }

  /**
   * Gets the current state of a message-handling bus
   */
  get state(): BusState {
    return this.internalState
  }

  /**
   * Reports how the bus is doing, for health probes and alerts. It's worked out from what the bus already knows, so it
   * asks the broker and database nothing, takes microseconds, and can be called at any time, even before `initialize()`
   * and after `dispose()`. It never throws.
   *
   * Use `live` for a liveness probe, `ready` for a readiness probe and `status` for alerts. An outage only changes
   * `status`: a restart wouldn't fix it, and an API in the same process can still serve what doesn't need the bus.
   * @returns the health of the bus, with the details of its transport and persistence
   * @example
   * createServer(({ url }, response) => {
   *   const { live, ready } = bus.health()
   *   response.writeHead((url === '/live' ? live : ready) ? 200 : 503).end()
   * }).listen(8080)
   */
  health(): BusHealth {
    return this.healthReporter.report()
  }

  /**
   * Whether `start()` can be called on the bus: false for a send-only bus, and for a bus with a `Receiver`, whose
   * messages are passed in with `receive()`. Code that runs the bus' lifecycle, such as a framework integration,
   * reads it to know whether to call `start()` after `initialize()`.
   * @example
   * await bus.initialize()
   * if (bus.canStart) {
   *   await bus.start()
   * }
   */
  get canStart(): boolean {
    return !this.sendOnly && !this.receiver
  }

  /**
   * Runs a step of the bus' lifecycle once those called before it have finished, so the transport never has to deal with
   * two at once
   */
  private async inTurn<T>(step: () => Promise<T>): Promise<T> {
    const result = this.lastStep.then(step)
    this.lastStep = result.catch(() => undefined)
    return result
  }

  private assertNotDisposed(): void {
    if (this.isDisposed) {
      throw new InvalidOperation(
        'The bus has been disposed, so it can not be used again. Build another bus, with a new transport.'
      )
    }
  }

  /**
   * Reads or changes parked messages, which `dispose()` waits for. It isn't a step of the lifecycle, so it can be done
   * while the bus stops, such as in a handler.
   */
  private async onParkedMessages<T>(
    work: (parkedMessages: ParkedMessages) => Promise<T>
  ): Promise<T> {
    if (this.isClosed) {
      this.assertNotDisposed()
    }
    return this.dependencies.workInProgress.runBusWork(async () =>
      work(this.parkedMessages)
    )
  }

  /**
   * Reads or changes dead letters, which `dispose()` waits for. Only connecting is a step of the lifecycle.
   */
  private async onDeadLetters<T>(
    work: (deadLetters: DeadLetters) => Promise<T>
  ): Promise<T> {
    if (this.isClosed) {
      this.assertNotDisposed()
    }
    if (this.sendOnly || this.scheduler) {
      throw new InvalidOperation(
        `A ${this.sendOnly ? 'send-only bus' : 'scheduler'} receives no messages, so it has no dead letters. Use the bus of the service whose dead letters you want.`
      )
    }
    return this.dependencies.workInProgress.runBusWork(async () => {
      this.deadLetters.assertSupported()
      if (!this.provisioner.isConnected) {
        await this.inTurn(async () => this.provisioner.connectTransport())
      }
      return work(this.deadLetters)
    })
  }

  private assertInitialized(action: string): void {
    if (this.isClosed) {
      this.assertNotDisposed()
    }
    if (!this.isInitialized) {
      throw new InvalidOperation(
        `The bus must be initialized before ${action}. Call initialize() first, and wait until it resolves.`
      )
    }
  }

  private async startTransportAndWorkers(call: number): Promise<void> {
    if (this.wasStoppedSince(call)) {
      return
    }
    this.shutdownBudget = this.createShutdownBudget()
    this.hasLoggedTimeout = false
    this.logger.info('Bus starting...')

    let runInBackground: ReturnType<MiddlewarePipeline['enterBackground']>
    try {
      runInBackground = this.middlewarePipeline.enterBackground()
    } catch (error) {
      // Nothing has been started yet
      this.internalState = BusState.Stopped
      throw error
    }

    const { scheduleRunner } = this
    if (scheduleRunner) {
      await this.orStopped(call, async () =>
        scheduleRunner.register(() => call !== this.startStopCalls)
      )
      if (this.wasStoppedSince(call)) {
        return
      }
    }

    this.healthReporter.starting()
    if (this.scheduler) {
      // A scheduler doesn't read from a queue, and only sends scheduled messages
      this.internalState = BusState.Started
      this.stopping = new AbortController()
      runInBackground(() => this.startSendingStored())
      this.logger.info('Scheduler started, sending scheduled messages')
      return
    }

    await this.orStopped(call, async () =>
      runInBackground(() => this.transport.start?.())
    )
    this.isTransportStarted = true

    if (this.wasStoppedSince(call)) {
      return
    }

    this.internalState = BusState.Started
    this.stopping = new AbortController()
    runInBackground(() => {
      this.workers = Array.from({ length: this.concurrency }, async () =>
        this.dependencies.workInProgress.runBusWork(async () =>
          this.applicationLoop()
        )
      )
      this.startSendingStored()
    })

    this.logger.info(`Bus started with concurrency ${this.concurrency}`)
  }

  /**
   * Waits for a step of starting. If it fails, the bus is stopped again.
   */
  private async orStopped(
    call: number,
    step: () => Promise<void>
  ): Promise<void> {
    try {
      await step()
    } catch (error) {
      if (call === this.startStopCalls) {
        this.internalState = BusState.Stopped
      }
      throw error
    }
  }

  private startSendingStored(): void {
    this.delayedDelivery.start()
    this.scheduleRunner?.start(this.stopping.signal)
  }

  /**
   * Whether `stop()` was called before a call to `start()` finished, so it doesn't start. The stop comes next.
   */
  private wasStoppedSince(call: number): boolean {
    if (call === this.startStopCalls) {
      return false
    }
    this.logger.info('Bus was stopped before it finished starting')
    return true
  }

  private async stopInTurn(): Promise<void> {
    this.internalState = BusState.Stopping
    this.stopping.abort()
    this.logger.info('Bus stopping...')
    const call = ++this.startStopCalls
    this.lastStop = this.inTurn(async () => this.stopTransportAndWorkers(call))
    await this.lastStop
  }

  private async stopTransportAndWorkers(call: number): Promise<void> {
    try {
      await Promise.all([
        this.delayedDelivery.stop(),
        this.scheduleRunner?.stop()
      ])
      if (this.isTransportStarted) {
        this.isTransportStarted = false
        await this.transport.stop?.()
      }
    } finally {
      await Promise.all(this.workers)
      // Unless start() was called meanwhile, and waits for this
      if (call === this.startStopCalls) {
        this.internalState = BusState.Stopped
      }
    }
    this.logger.info('Bus stopped')
  }

  /**
   * Runs a single worker. It handles its own errors, so it never rejects.
   */
  private async applicationLoop(): Promise<void> {
    // After start() has finished
    await sleep(0)
    while (this.internalState === BusState.Started) {
      const readStartedAt = Date.now()
      const messageRead = await this.handleNextMessage()

      // Avoids locking up CPU when there are no messages to be processed. A transport that waited for a message
      // before coming back empty, as the in-memory queue and long polling brokers do, has already waited, and
      // sleeping on top of that would delay a message that arrives straight after.
      if (!messageRead) {
        const readDuration = Date.now() - readStartedAt
        if (readDuration < EMPTY_QUEUE_SLEEP_MS) {
          // Rejects once stop() is called
          await setTimeout(EMPTY_QUEUE_SLEEP_MS - readDuration, undefined, {
            signal: this.stopping.signal
          }).catch(() => undefined)
        }
      }
    }
  }

  /**
   * Reads and handles the next message from the transport
   * @returns true if a message was read, whatever happened to it, so the worker reads the next one straight away
   */
  private async handleNextMessage(): Promise<boolean> {
    try {
      const message = await this.healthReporter.trackRead(async () =>
        this.transport.readNextMessage()
      )
      if (message) {
        await this.messageProcessor.handleReceivedMessage(message)
        return true
      }
    } catch (error) {
      this.logger.error(
        'Failed to handle and dispatch message from transport',
        { error: serializeError(error) }
      )
    }
    return false
  }

  /**
   * Creates the context passed to the work of a `transaction()`. Its sends go through the transaction's outbox.
   */
  private createTransactionContext(
    outbox: Outbox
  ): TransactionContext &
    Required<Pick<TransactionContext, 'failTransaction'>> {
    return Object.freeze({
      transaction: outbox.transaction,
      send: async <TCommand extends Command>(
        command: TCommand,
        options?: SendOptions
      ) => this.send(command, options),
      publish: async <TEvent extends Event>(
        event: TEvent,
        options?: SendOptions
      ) => this.publish(event, options),
      failTransaction: async (cause?: unknown) =>
        this.outboxRunner.failTransaction(outbox, cause)
    })
  }

  /**
   * Shuts the bus down once a signal arrives, so that the process can end. If the application listens for the signal too,
   * it closes things in its own order and may still send, so the bus only stops.
   */
  private interrupt(signal: NodeJS.Signals, applicationListens: boolean): void {
    if (!applicationListens) {
      this.disposeOnInterrupt(signal, async () => {
        if (!this.isInitialized) {
          // Another bus has work to finish. Disposing this one now could make initialize() reject, which could end the process.
          await this.lastStep
        }
        await this.dispose()
      })
      return
    }
    // The application's listener may have disposed it already
    if (this.isInitialized && !this.isDisposed) {
      this.logger.info(
        `Received ${signal}. Stopping the bus. Something else listens for it too, so the application has to call dispose() to close the bus' connections.`
      )
      // Not awaited, since a signal listener can't be. It never rejects.
      void this.stopOnInterrupt(signal)
    }
  }

  private async stopOnInterrupt(signal: NodeJS.Signals): Promise<void> {
    try {
      await this.stop()
    } catch (error) {
      this.logger.error('Failed to stop bus after an interrupt signal', {
        signal,
        error: serializeError(error)
      })
    }
    // It doesn't keep the process running, so there's only a warning if something else does
    await setTimeout(UNDISPOSED_WARNING_MS, undefined, { ref: false })
    this.warnIfNotDisposed(signal)
  }

  private disposeOnInterrupt(
    signal: NodeJS.Signals,
    dispose: () => Promise<void>
  ): void {
    this.isInterrupted = true
    this.logger.info(
      `Received ${signal}. Disposing the bus once the messages being handled are finished.`
    )
    dispose().catch(error =>
      this.logger.error('Failed to dispose bus after an interrupt signal', {
        signal,
        error: serializeError(error)
      })
    )
  }

  /**
   * Says why the process may still be running, unless the application has disposed the bus, or started it again
   */
  private warnIfNotDisposed(signal: NodeJS.Signals): void {
    if (
      this.isDisposed ||
      [BusState.Started, BusState.Starting].includes(this.state)
    ) {
      return
    }
    this.logger.warn(
      `The bus stopped after ${signal} but hasn't been disposed, so its connections may keep the process running. It only disposes itself when nothing else listens for ${signal}, and something does: your application, or a library such as OpenTelemetry's auto-instrumentation. Call bus.dispose() from a ${signal} listener of your own once the application is done sending, or remove the other listener so that the bus disposes itself. See https://node-ts.github.io/bus/getting-started/shutting-down`
    )
  }
}
