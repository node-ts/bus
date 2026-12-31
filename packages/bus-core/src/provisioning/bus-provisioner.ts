import { MessageTypes } from '@node-ts/bus-messages'
import { ContainerAdapter } from '../container'
import { HandlerRegistry } from '../handler'
import { Logger } from '../logger'
import { isOutgoingMessageStore } from '../outgoing-message/outgoing-message-store'
import { PERSISTED_SCHEDULES, ScheduleState } from '../schedule/schedule-state'
import { ScheduledMessages } from '../schedule/scheduled-messages'
import {
  Transport,
  TransportInitializationOptions,
  TransportProvisionOptions
} from '../transport'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { assertWorkflowKeysSupported } from '../workflow/assert-workflow-keys-supported'
import { WorkflowStateNameReserved } from '../workflow/error'
import { isWorkflowStateClass } from '../workflow/is-workflow-state-class'
import { PersistedWorkflow, Persistence } from '../workflow/persistence'
import { WorkflowRegistry } from '../workflow/registry'
import {
  MessageTopicVerificationNotSupported,
  PruneIncomplete,
  PruneRefused,
  ResourcesNotProvisioned
} from './error'
import { ProvisioningPlan, ProvisionOptions } from './provisioning-plan'
import { PruneOptions, PruningPlan } from './pruning-plan'

/**
 * How a bus is configured, as far as what it needs on its transport and persistence goes
 */
export interface BusProvisionerOptions {
  sendOnly: boolean
  /**
   * Whether the bus is configured with `asScheduler()`
   */
  scheduler: boolean
  /**
   * Whether the bus is configured with `withOutbox()` or `withSchedule()`, which both need transactions
   */
  outbox: boolean
  /**
   * Whether the bus is configured with `withOutbox()`, so that its workflows save their state in transactions
   */
  handlesInTransactions: boolean
  /**
   * Whether the bus is configured with `withDelayedDelivery({ parkAfterRefusals })`
   */
  parking: boolean
  concurrency: number
  /**
   * Whether the bus is configured with `withAutoProvision()`
   */
  autoProvision: boolean
  /**
   * Whether to check that everything exists, which `withResourceVerification(false)` turns off
   */
  verifyResources: boolean
  /**
   * Whether to check the topics of the messages the bus sends too, as `withResourceVerification({ sentMessages: true })`
   * asks for
   */
  verifySentMessages: boolean
  /**
   * The `$name` of each message listed with `withSentMessages()`, or `undefined` if it wasn't called
   */
  sentMessageNames: string[] | undefined
  /**
   * Whether the transport has to know how long it holds a message for
   */
  requiresLeaseRenewal: boolean
}

/**
 * Works out what a bus needs on its transport and persistence, and creates, checks or prunes it
 */
export class BusProvisioner {
  /**
   * Registers the workflows' handlers, started by the first `provision()`, `prune()` or `initialize()`
   */
  private workflowRegistration: Promise<void> | undefined
  private isTransportConnected = false

  constructor(
    private readonly transport: Pick<
      Transport,
      | 'endpointName'
      | 'hasMessageTopics'
      | 'connect'
      | 'findMissingMessageTopics'
      | 'initialize'
      | 'provision'
      | 'prune'
    >,
    private readonly persistence: Persistence,
    private readonly workflowRegistry: Pick<
      WorkflowRegistry,
      'initialize' | 'getPersistedWorkflows' | 'getWorkflowStateNames'
    >,
    private readonly handlerRegistry: HandlerRegistry,
    private readonly container: ContainerAdapter | undefined,
    private readonly messageTypes: MessageTypes,
    private readonly options: BusProvisionerOptions,
    private readonly scheduledMessages: ScheduledMessages,
    private readonly assertNotDisposed: () => void,
    private readonly settledMessages: Pick<
      SettledMessageReporter,
      'unreadable'
    >,
    private readonly logger: Logger
  ) {}

  /**
   * Whether the transport was connected, so that it can be used without taking turns with the bus' lifecycle steps
   */
  get isConnected(): boolean {
    return this.isTransportConnected
  }

  /**
   * Registers the handlers of the bus' workflows, once, so provisioning and initializing know every message the
   * bus handles and every workflow state it stores. A send-only bus has no workflows. Registering is only tried
   * once: if it failed, calling this again rejects with the same error rather than skipping it.
   */
  async registerWorkflows(): Promise<void> {
    if (this.options.sendOnly) {
      return
    }
    this.workflowRegistration ??= this.workflowRegistry.initialize(
      this.handlerRegistry,
      this.container
    )
    await this.workflowRegistration
  }

  /**
   * Opens the persistence and transport, once the bus' configuration has been checked, and has them check that what
   * the bus needs exists. With `withAutoProvision()`, it's provisioned first instead.
   * @throws ResourcesNotProvisioned if something the bus needs doesn't exist, unless it isn't checked
   * @throws WorkflowKeysNotSupported if workflows need keys that the persistence's transactions can't keep unique
   */
  async initializeResources(): Promise<void> {
    const { autoProvision } = this.options
    if (autoProvision) {
      await this.provisionResources({})
    }
    // There's no need to check what's just been provisioned
    const verifyResources = this.options.verifyResources && !autoProvision

    if (this.usesPersistence() && this.persistence.initialize) {
      this.logger.info('Initializing persistence...')
      await this.persistence.initialize({
        workflows: this.getPersistedWorkflows(),
        verifyResources,
        outbox: this.options.outbox,
        parking: this.options.parking
      })
    }
    await this.assertTransactionsSupportKeys()

    await this.connectTransport()
    if (this.transport.initialize) {
      // A scheduler only sends, so its transport doesn't set up a queue to receive from
      await this.transport.initialize({
        ...this.getHandledMessages(),
        isHandled: this.createIsHandled(),
        sendOnly: this.options.sendOnly || this.options.scheduler,
        verifyResources,
        autoProvision,
        requiresLeaseRenewal: this.options.requiresLeaseRenewal,
        reportUnreadableMessage: (failure, deadLettered) =>
          this.settledMessages.unreadable(failure, deadLettered)
      })
    }
    if (verifyResources) {
      await this.verifyMessageTopics()
    }
  }

  /**
   * Begins a transaction, only to see whether it can insert workflow state with a key, and rolls it back. Without this, the
   * first message that starts a workflow would be retried until it's dead-lettered.
   * @throws WorkflowKeysNotSupported if it can't, and the bus needs it
   */
  private async assertTransactionsSupportKeys(): Promise<void> {
    const keyed = this.getPersistedWorkflows().find(({ hasKey }) => hasKey)
    if (!this.options.handlesInTransactions || !keyed) {
      return
    }
    const transaction = await this.persistence.beginTransaction!()
    try {
      assertWorkflowKeysSupported(
        transaction,
        this.persistence.constructor.name,
        new keyed.workflowStateType().$name,
        true
      )
    } finally {
      await transaction.rollback()
    }
  }

  /**
   * Checks that the topic or exchange of each message `provision()` creates one for exists. Buses of 2.0 can run with one
   * missing, so it's only done when it's asked for, other than for the messages of schedules, which are sure to be sent.
   * @throws ResourcesNotProvisioned naming each one that's missing
   * @throws MessageTopicVerificationNotSupported if the transport can't check them
   */
  private async verifyMessageTopics(): Promise<void> {
    const { verifySentMessages } = this.options
    const messageNames = verifySentMessages
      ? this.getMessageNames()
      : this.scheduledMessages.getNames()
    if (
      !this.transport.hasMessageTopics ||
      !(verifySentMessages || messageNames.length)
    ) {
      return
    }
    const adapterName = this.transport.constructor.name
    if (!this.transport.findMissingMessageTopics) {
      throw new MessageTopicVerificationNotSupported(
        adapterName,
        verifySentMessages
      )
    }
    const missing = await this.transport.findMissingMessageTopics(messageNames)
    if (missing.length) {
      throw new ResourcesNotProvisioned(adapterName, missing)
    }
  }

  /**
   * Creates what the bus needs, as `BusInstance.provision()` describes
   */
  async provision(options: ProvisionOptions = {}): Promise<ProvisioningPlan[]> {
    await this.registerWorkflows()
    // Not with withAutoProvision(), which creates a topic or exchange as a message is first sent
    this.warnIfSentMessagesAreUnknown()
    return this.provisionResources(options)
  }

  /**
   * Gets the messages that have a topic or exchange provisioned, as `BusInstance.getProvisionedMessageNames()` describes
   */
  async getProvisionedMessageNames(): Promise<string[] | undefined> {
    await this.registerWorkflows()
    return this.transport.hasMessageTopics &&
      !this.options.scheduler &&
      !this.options.autoProvision
      ? this.getMessageNames()
      : undefined
  }

  private async provisionResources(
    options: ProvisionOptions
  ): Promise<ProvisioningPlan[]> {
    const dryRun = options.dryRun ?? false
    this.logger.info(
      dryRun ? 'Planning provisioning' : 'Provisioning resources...'
    )
    await this.registerWorkflows()
    // Fails before anything is created if a schedule can't create its message
    this.scheduledMessages.getNames()

    const plans: ProvisioningPlan[] = []
    if (this.usesPersistence() && this.persistence.provision) {
      plans.push(
        await this.persistence.provision({
          workflows: this.getPersistedWorkflows(),
          dryRun,
          parking: this.options.parking
        })
      )
    }
    if (this.transport.provision) {
      if (!dryRun) {
        await this.connectTransport()
      }
      plans.push(
        await this.transport.provision({
          ...this.getHandledMessages(),
          messageNames: this.getMessageNames(),
          sendOnly: this.options.sendOnly || this.options.scheduler,
          // A scheduler sends the stored messages of every service that shares its persistence
          sendsAnyMessage: this.options.scheduler,
          verifyMessageTopics:
            this.options.verifyResources &&
            (this.options.verifySentMessages ||
              this.scheduledMessages.schedules.length > 0),
          dryRun
        })
      )
    }

    this.logger.info(
      dryRun ? 'Provisioning planned' : 'Resources provisioned',
      {
        resources: plans.reduce(
          (count, plan) => count + plan.resources.length,
          0
        )
      }
    )
    return plans
  }

  /**
   * Finds, and with `apply` removes, what the bus no longer needs, as `BusInstance.prune()` describes
   */
  async prune(options: PruneOptions = {}): Promise<PruningPlan[]> {
    const apply = options.apply ?? false
    if (this.options.sendOnly || this.options.scheduler) {
      throw new PruneRefused(
        this.transport.endpointName,
        this.options.sendOnly ? 'send-only' : 'scheduler'
      )
    }
    await this.registerWorkflows()
    const handled = this.getHandledMessages()
    const handlesNothing =
      handled.handledMessageNames.length === 0 &&
      handled.topicIdentifiers.length === 0
    if (handlesNothing && !options.allowEmpty) {
      throw new PruneRefused(this.transport.endpointName, 'handles-nothing')
    }
    // Its queue may be subscribed by hand, to a topic the bus doesn't know, so that subscription would look orphaned
    if (
      !options.allowCustomHandlersWithoutTopic &&
      this.handlerRegistry
        .getResolvers()
        .some(({ topicIdentifier }) => !topicIdentifier)
    ) {
      throw new PruneRefused(
        this.transport.endpointName,
        'custom-handler-without-topic'
      )
    }
    if (!this.transport.prune) {
      return []
    }

    this.logger.info(
      apply ? 'Pruning resources...' : 'Finding resources to prune'
    )
    await this.connectTransport()
    const plan = await this.transport.prune({
      ...handled,
      messageNames: this.getMessageNames(),
      apply,
      only: options.only,
      keep: options.keep ?? [],
      allowMissing: options.allowMissing ?? false
    })
    this.logger.info(apply ? 'Resources pruned' : 'Resources to prune found', {
      adapter: plan.adapter,
      resources: plan.resources.length,
      removed: plan.removed.length,
      failed: plan.failed.length,
      notFound: plan.notFound.length
    })
    if (plan.failed.length) {
      throw new PruneIncomplete(this.transport.endpointName, [plan])
    }
    return [plan]
  }

  /**
   * Gets the workflow state the bus stores, and that of its schedules, which is stored the same way
   * @throws WorkflowStateNameReserved if a workflow's state has the name of that
   */
  private getPersistedWorkflows(): PersistedWorkflow[] {
    const workflows = this.workflowRegistry.getPersistedWorkflows()
    if (!this.scheduledMessages.schedules.length) {
      return workflows
    }
    if (
      this.workflowRegistry.getWorkflowStateNames().includes(ScheduleState.NAME)
    ) {
      throw new WorkflowStateNameReserved(
        ScheduleState.NAME,
        ScheduleState.NAME,
        'withSchedule()'
      )
    }
    return [...workflows, PERSISTED_SCHEDULES]
  }

  /**
   * Whether the bus stores anything in its persistence: workflow state, or messages sent later
   */
  private usesPersistence(): boolean {
    return (
      this.getPersistedWorkflows().length > 0 ||
      isOutgoingMessageStore(this.persistence)
    )
  }

  /**
   * Connects the transport, once, whether the bus is provisioning or initializing first. If it fails, the next call
   * tries again. The bus runs one of those at a time, so calls don't overlap.
   * @throws InvalidOperation if the bus was disposed meanwhile, since nothing would close the connection
   */
  async connectTransport(): Promise<void> {
    if (this.isTransportConnected) {
      return
    }
    this.assertNotDisposed()
    await this.transport.connect?.({ concurrency: this.options.concurrency })
    this.isTransportConnected = true
  }

  /**
   * Gets the messages the bus handles, by name, and the topics of its custom handlers
   */
  private getHandledMessages(): Pick<
    TransportProvisionOptions,
    'handledMessageNames' | 'topicIdentifiers'
  > {
    return {
      handledMessageNames: this.handlerRegistry.getMessageNames(),
      topicIdentifiers: [
        ...new Set(this.handlerRegistry.getExternallyManagedTopicIdentifiers())
      ]
    }
  }

  /**
   * Creates the check of whether any handler, workflow or custom handler handles a message
   */
  private createIsHandled(): TransportInitializationOptions['isHandled'] {
    const messageNames = new Set(this.handlerRegistry.getMessageNames())
    const resolvers = this.handlerRegistry.getResolvers()
    return message =>
      messageNames.has(message.$name) ||
      resolvers.some(({ resolver }) => resolver(message))
  }

  /**
   * Warns when the bus was told nothing about the messages it sends, and its transport needs a topic or exchange for
   * each. Publishing one from a handler would then fail, and the message being handled would be dead-lettered.
   */
  private warnIfSentMessagesAreUnknown(): void {
    if (
      this.transport.hasMessageTopics &&
      !this.options.scheduler && // it may send anything
      !this.options.sentMessageNames &&
      this.getTypedMessageNames().length === 0
    ) {
      this.logger.warn(
        "The bus has no message types, so no topic or exchange is provisioned for a message it sends but doesn't handle, and its runtime permissions don't allow sending one. List what it sends with withSentMessages(), or call it with no arguments if it sends nothing else."
      )
    }
  }

  /**
   * Gets the `$name` of every message the bus handles, has message types for or was told it sends, or that a schedule sends
   */
  private getMessageNames(): string[] {
    return [
      ...new Set([
        ...this.handlerRegistry.getMessageNames(),
        ...this.getTypedMessageNames(),
        ...(this.options.sentMessageNames ?? []),
        ...this.scheduledMessages.getNames()
      ])
    ]
  }

  /**
   * Gets the `$name` of every message the bus has message types for, leaving out workflow state, which is never sent
   */
  private getTypedMessageNames(): string[] {
    const workflowStateNames = new Set(
      this.workflowRegistry.getWorkflowStateNames()
    )
    return Object.entries(this.messageTypes.messages)
      .filter(
        ([name, typeKey]) =>
          !workflowStateNames.has(name) &&
          !isWorkflowStateClass(this.messageTypes.types[typeKey]?.class)
      )
      .map(([name]) => name)
  }
}
