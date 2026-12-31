import {
  Message,
  MessageAttributes,
  MessageDeclaration
} from '@node-ts/bus-messages'
import { ContainerAdapter } from '../../container'
import {
  FunctionHandler,
  HandlerContext,
  HandlerDispatchRejected,
  HandlerRegistry
} from '../../handler'
import { getMessageName } from '../../handler/get-message-name'
import { Logger } from '../../logger'
import { MessageHandlingContext } from '../../message-handling-context'
import { MessageLifecycleContext } from '../../message-lifecycle-context'
import {
  UnitOfWorkContext,
  WorkflowStateStore
} from '../../outbox/unit-of-work-context'
import { UnrestoredValueWarning } from '../../serialization/unrestored-value-warning'
import { BusDependencies } from '../../service-bus/bus-dependencies'
import { TransportMessage } from '../../transport'
import { ClassConstructor } from '../../util'
import { randomUUID } from '../../util/node-builtins'
import { applyWorkflowStateChange } from '../apply-workflow-state-change'
import { assertWorkflowKeysSupported } from '../assert-workflow-keys-supported'
import { configureClassWorkflow } from '../configure-class-workflow'
import { FunctionWorkflow } from '../define-workflow'
import {
  WorkflowAlreadyInitialized,
  WorkflowHandlerFailed,
  WorkflowInstanceNotFound,
  WorkflowKeyInvalid,
  WorkflowKeysNotSupported,
  WorkflowKeysNotSupportedReason,
  WorkflowNameAlreadyRegistered,
  WorkflowNotRecognized,
  WorkflowRegisteredAfterInitialization
} from '../error'
import {
  FunctionWorkflowDefinition,
  FunctionWorkflowHandler,
  isFunctionWorkflow
} from '../function-workflow-definition'
import {
  MessageWorkflowMapping,
  WorkflowStartMapping
} from '../message-workflow-mapping'
import {
  InsertWorkflowStateOptions,
  PersistedWorkflow,
  Persistence,
  WorkflowStateQuery
} from '../persistence'
import { resolveKeyField } from '../resolve-key-field'
import { toPersistedLookupValue } from '../to-persisted-lookup-value'
import { Workflow } from '../workflow'
import { WorkflowContext } from '../workflow-context'
import { createWorkflowKey, resolveWorkflowKeyValue } from '../workflow-key'
import { WorkflowState, WorkflowStatus } from '../workflow-state'
import { WorkflowHandlerResult } from '../workflow-state-change'
import { WorkflowHandlerFn } from './workflow-handler-fn'

/**
 * A default lookup that will match a workflow by its id with the workflowId
 * stored in the sticky attributes
 */
const workflowLookup: MessageWorkflowMapping = {
  lookup: (
    _: Message,
    attributes: MessageAttributes<{}, { workflowId: string | undefined }>
  ) => attributes.stickyAttributes.workflowId,
  mapsTo: '$workflowId'
}

/**
 * The most ids of workflow instances logged for a message that matches them
 */
const MAX_LOGGED_WORKFLOW_IDS = 5

/**
 * A message that a workflow handles, which found no running instance of it
 */
interface UnmatchedWorkflowMessage {
  message: Message
  attributes: MessageAttributes
  workflowName: string
  workflowStateType: ClassConstructor<WorkflowState>
  mapsTo: MessageWorkflowMapping['mapsTo']
  ifNotFound: MessageWorkflowMapping['ifNotFound']
  /**
   * What the lookup of the mapping returned for the message
   */
  lookupResult: unknown
  /**
   * What the persistence was asked for, or `undefined` if no instance can have what the lookup returned
   */
  lookupValue: WorkflowStateQuery['value'] | undefined
}

/**
 * A class workflow, or a workflow declared with `defineWorkflow`, as `withWorkflow()` takes it
 */
type WorkflowToRegister =
  ClassConstructor<Workflow<WorkflowState>> | FunctionWorkflow<WorkflowState>

/**
 * A class workflow, or a workflow declared with `defineWorkflow` with the handlers it holds
 */
type RegisteredWorkflow =
  | ClassConstructor<Workflow<WorkflowState>>
  | FunctionWorkflowDefinition<WorkflowState>

/**
 * Calls one workflow handler for a message, whichever way the workflow was declared
 */
type WorkflowHandlerInvoker = (
  message: Message,
  workflowState: Readonly<WorkflowState>,
  attributes: MessageAttributes,
  context: HandlerContext
) => Promise<WorkflowHandlerResult<WorkflowState>>

/**
 * A workflow's handlers, in the same shape for class workflows and workflows declared with `defineWorkflow`
 */
interface WorkflowHandlers {
  workflowName: string
  /**
   * Names the workflow in an error (see `describeWorkflow`)
   */
  description: string
  workflowStateType: ClassConstructor<WorkflowState>
  workflowStateName: string
  startedBy: Map<
    MessageDeclaration<Message>,
    {
      invoke: WorkflowHandlerInvoker
      customLookup: WorkflowStartMapping | undefined
    }
  >
  when: Map<
    MessageDeclaration<Message>,
    {
      invoke: WorkflowHandlerInvoker
      customLookup: MessageWorkflowMapping | undefined
    }
  >
}

/**
 * A workflow that's been checked, with the field of its state that holds its key, if it has one
 */
interface InitializedWorkflow extends WorkflowHandlers {
  keyField: string | undefined
}

/**
 * Names the type of a lookup value for a log, without the value, such as `Array` or `Object`
 */
const describeType = (value: unknown): string =>
  typeof value === 'object'
    ? (value?.constructor?.name ?? 'object')
    : typeof value

/**
 * Describes the workflow instances a message is ignored for, for a log
 */
const describeInstances = (workflowState: WorkflowState[]) => ({
  instances: workflowState.length,
  workflowIds: workflowState
    .slice(0, MAX_LOGGED_WORKFLOW_IDS)
    .map(state => state.$workflowId)
})

/**
 * Names a workflow for a log or an error
 */
const workflowNameOf = (workflow: RegisteredWorkflow): string =>
  isFunctionWorkflow(workflow)
    ? workflow.name
    : workflow.prototype.constructor.name || 'a class with no name'

/**
 * Describes a workflow for an error, with the messages it handles, which a minifier keeps the names of
 * @example describeWorkflow('OrderWorkflow', [OrderPlaced], [CardCharged]) =>
 *   'OrderWorkflow (started by my-app/order-placed, handles my-app/card-charged)'
 */
const describeWorkflow = (
  name: string,
  startedBy: Iterable<MessageDeclaration<Message>>,
  when: Iterable<MessageDeclaration<Message>>
): string => {
  const messages = [
    ...Array.from(
      startedBy,
      message => `started by ${getMessageName(message)}`
    ),
    ...Array.from(when, message => `handles ${getMessageName(message)}`)
  ]
  return `${name} (${messages.join(', ') || 'handles no messages'})`
}

/**
 * The central workflow registry that holds all workflows managed by the application. This includes
 *   - the list of workflows
 *   - what messages start the workflow
 *   - what messages are handled by each workflow
 * This registry is also responsible for dispatching messages to workflows as they are received.
 */
export class WorkflowRegistry {
  private workflowRegistry: RegisteredWorkflow[] = []
  private classWorkflows: ClassConstructor<Workflow<WorkflowState>>[] = []
  /**
   * The description of the workflow that uses each state, by the state's `$name`
   */
  private workflowsByStateName = new Map<string, string>()
  private persistedWorkflows: PersistedWorkflow[] = []
  private isInitialized = false
  private isInitializing = false
  private logger: Logger
  private persistence: Persistence
  private unrestoredValueWarning: UnrestoredValueWarning
  private dependencies: BusDependencies
  private messageHandlingContext: MessageHandlingContext
  private messageLifecycleContext: MessageLifecycleContext
  private unitOfWorkContext: UnitOfWorkContext

  /**
   * @param dependencies what the parts of the bus the registry belongs to share
   * @param persistence where workflow state is stored, which may be shared with other buses
   * @param messageHandlingContext the handling context of the bus the registry belongs to
   * @param messageLifecycleContext the lifecycle context of the bus, which says if a handler failed or returned the
   * message
   * @param unitOfWorkContext the unit of work context of the bus, which holds where the message being handled reads
   * and saves its workflow state
   */
  prepare(
    dependencies: BusDependencies,
    persistence: Persistence,
    messageHandlingContext: MessageHandlingContext,
    messageLifecycleContext: MessageLifecycleContext,
    unitOfWorkContext: UnitOfWorkContext
  ): void {
    this.logger = dependencies.loggerFactory(
      '@node-ts/bus-core:workflow-registry'
    )
    this.dependencies = dependencies
    this.unrestoredValueWarning = new UnrestoredValueWarning(
      dependencies,
      this.logger
    )
    this.persistence = persistence
    this.messageHandlingContext = messageHandlingContext
    this.messageLifecycleContext = messageLifecycleContext
    this.unitOfWorkContext = unitOfWorkContext
  }

  /**
   * Registers a workflow to be initialized with the bus
   * @param workflowToRegister a class that extends `Workflow`, or a workflow declared with `defineWorkflow`
   * @throws WorkflowNotRecognized if it's neither
   * @throws WorkflowRegisteredAfterInitialization if workflows have already been initialized
   * @throws WorkflowNameAlreadyRegistered if it's already registered, or it's declared with `defineWorkflow` and its
   * state has the same `$name` as another's. Only `initialize()` knows the state of a class workflow.
   */
  register(workflowToRegister: WorkflowToRegister): void {
    if (
      typeof workflowToRegister !== 'function' &&
      !isFunctionWorkflow(workflowToRegister)
    ) {
      throw new WorkflowNotRecognized(workflowToRegister)
    }
    const workflow: RegisteredWorkflow = workflowToRegister
    const workflowName = workflowNameOf(workflow)
    if (this.isInitialized) {
      throw new WorkflowRegisteredAfterInitialization(workflowName)
    }

    // Classes aren't compared by name, since a minifier can give several the same one
    if (this.workflowRegistry.includes(workflow)) {
      throw new WorkflowNameAlreadyRegistered(workflowName)
    }
    if (isFunctionWorkflow(workflow)) {
      const sameState = this.workflowRegistry
        .filter(isFunctionWorkflow)
        .find(({ name }) => name === workflow.name)
      if (sameState) {
        throw new WorkflowNameAlreadyRegistered(
          workflow.name,
          [sameState, workflow].map(
            shared => this.getFunctionWorkflowHandlers(shared).description
          )
        )
      }
    }

    this.workflowRegistry.push(workflow)
    if (!isFunctionWorkflow(workflow)) {
      this.classWorkflows.push(workflow)
    }
  }

  /**
   * Initialize all services that are used to support workflows. This registers all messages subscribed to
   * in workflows as handlers with the bus, and records how each workflow state is stored (see
   * `getPersistedWorkflows()`), which the bus passes to its persistence to provision and initialize.
   *
   * This should be called once, before the bus provisions or initializes.
   * @throws WorkflowKeyMisconfigured if the mappings of a workflow's `startedBy` handlers can't be used
   * @throws WorkflowKeysNotSupported if a `startedBy` has a mapping, and the persistence can't keep its key unique
   * @throws WorkflowNameAlreadyRegistered if the states of two workflows have the same `$name`, whichever way each was
   * declared
   */
  async initialize(
    handlerRegistry: HandlerRegistry,
    container: ContainerAdapter | undefined
  ): Promise<void> {
    if (this.workflowRegistry.length === 0) {
      this.logger.info(
        'No workflows registered, skipping workflow initialization.'
      )
      return
    }

    if (this.isInitialized || this.isInitializing) {
      throw new WorkflowAlreadyInitialized()
    }

    this.logger.info('Initializing workflows...', {
      numWorkflows: this.workflowRegistry.length
    })
    this.isInitializing = true

    for (const workflow of this.workflowRegistry) {
      this.logger.debug('Initializing workflow', {
        workflow: workflowNameOf(workflow)
      })

      const workflowHandlers = isFunctionWorkflow(workflow)
        ? this.getFunctionWorkflowHandlers(workflow)
        : this.getClassWorkflowHandlers(workflow, container)

      const { workflowStateName, description } = workflowHandlers
      const sameState = this.workflowsByStateName.get(workflowStateName)
      if (sameState !== undefined) {
        throw new WorkflowNameAlreadyRegistered(workflowStateName, [
          sameState,
          description
        ])
      }
      this.workflowsByStateName.set(workflowStateName, description)

      const keyField = resolveKeyField(
        workflowHandlers.workflowName,
        Array.from(
          workflowHandlers.startedBy,
          ([message, { customLookup }]) => [message, customLookup] as const
        ),
        workflowHandlers.when.keys()
      )
      if (keyField !== undefined) {
        assertWorkflowKeysSupported(
          this.persistence,
          this.persistence.constructor.name
        )
      }
      const initializedWorkflow = { ...workflowHandlers, keyField }
      this.registerFnStartedBy(initializedWorkflow, handlerRegistry)
      this.registerFnHandles(initializedWorkflow, handlerRegistry)

      const lookupFields: string[] = Array.from(
        workflowHandlers.when.values(),
        ({ customLookup }) => (customLookup || workflowLookup).mapsTo
      )
      if (keyField !== undefined) {
        lookupFields.push(keyField)
      }
      this.persistedWorkflows.push({
        workflowStateType: workflowHandlers.workflowStateType,
        lookupFields: [...new Set(lookupFields)],
        ...(keyField === undefined ? {} : { hasKey: true })
      })
      this.logger.debug('Workflow initialized', {
        workflowName: workflowHandlers.workflowName
      })
    }

    this.workflowRegistry = []

    this.isInitialized = true
    this.isInitializing = false
    this.logger.info('Workflows initialized')
  }

  /**
   * Whether any workflows are registered and waiting to be initialized
   * @returns true if `initialize()` has workflows to initialize
   */
  hasWorkflowsToInitialize(): boolean {
    return this.workflowRegistry.length > 0
  }

  /**
   * Gets every registered class workflow, before or after they're initialized, which the bus resolves from its
   * container or constructs to handle a message
   * @returns the workflow classes
   */
  getClassWorkflows(): ClassConstructor<Workflow<WorkflowState>>[] {
    return [...this.classWorkflows]
  }

  /**
   * Gets each workflow state that's been initialized, and the fields its messages look it up by
   * @returns how each workflow state is stored
   */
  getPersistedWorkflows(): PersistedWorkflow[] {
    return [...this.persistedWorkflows]
  }

  /**
   * Gets the `$name` of the state of every workflow that's been initialized
   * @returns the workflow state names
   */
  getWorkflowStateNames(): string[] {
    return [...this.workflowsByStateName.keys()]
  }

  /**
   * Reads the handlers of a class workflow from its `configureWorkflow`, which is called without constructing the
   * workflow. The workflow is resolved from the container, or constructed with no arguments, only to handle a
   * message, each time it handles one.
   */
  private getClassWorkflowHandlers(
    WorkflowCtor: ClassConstructor<Workflow<WorkflowState>>,
    container: ContainerAdapter | undefined
  ): WorkflowHandlers {
    const { mapper, workflowStateType, workflowStateName } =
      configureClassWorkflow(WorkflowCtor)

    const invokerFor =
      (
        workflowHandler: keyof Workflow<WorkflowState>
      ): WorkflowHandlerInvoker =>
      async (message, workflowState, attributes, context) => {
        let workflow: Workflow<WorkflowState>
        if (container) {
          // The received message rather than the workflow's copy of the handling context, so the class handlers and
          // workflows that handle one delivery are given the same one
          const workflowFromContainer = container.get(WorkflowCtor, {
            message,
            messageAttributes: attributes,
            transportMessage: this.messageHandlingContext.getReceived()
          })
          if (workflowFromContainer instanceof Promise) {
            workflow = await workflowFromContainer
          } else {
            workflow = workflowFromContainer
          }
        } else {
          workflow = new WorkflowCtor()
        }

        const handler = workflow[
          workflowHandler
        ] as unknown as WorkflowHandlerFn<Message, WorkflowState>
        return handler.bind(workflow)(
          message,
          workflowState,
          attributes,
          context
        )
      }

    return {
      workflowName: WorkflowCtor.name,
      description: describeWorkflow(
        workflowNameOf(WorkflowCtor),
        mapper.onStartedBy.keys(),
        mapper.onWhen.keys()
      ),
      workflowStateType,
      workflowStateName,
      startedBy: new Map(
        Array.from(mapper.onStartedBy, ([messageType, options]) => [
          messageType,
          {
            invoke: invokerFor(
              options.workflowHandler as keyof Workflow<WorkflowState>
            ),
            customLookup: options.customLookup
          }
        ])
      ),
      when: new Map(
        Array.from(mapper.onWhen, ([messageType, options]) => [
          messageType,
          {
            invoke: invokerFor(
              options.workflowHandler as keyof Workflow<WorkflowState>
            ),
            customLookup: options.customLookup
          }
        ])
      )
    }
  }

  /**
   * Reads the handlers of a workflow declared with `defineWorkflow`, and passes each a `WorkflowContext`
   */
  private getFunctionWorkflowHandlers(
    workflow: FunctionWorkflowDefinition<WorkflowState>
  ): WorkflowHandlers {
    const invokerFor =
      (
        handler: Pick<FunctionWorkflowHandler<WorkflowState>, 'handle'>
      ): WorkflowHandlerInvoker =>
      async (message, workflowState, attributes, context) => {
        const workflowContext: WorkflowContext<WorkflowState> = {
          correlationId: context.correlationId,
          signal: context.signal,
          transaction: context.transaction,
          send: context.send.bind(context),
          publish: context.publish.bind(context),
          reply: context.reply.bind(context),
          failMessage: context.failMessage.bind(context),
          returnMessage: context.returnMessage.bind(context),
          addTelemetryFields: fields => context.addTelemetryFields?.(fields),
          attributes,
          complete: workflowStateChange => ({
            ...workflowStateChange,
            $status: WorkflowStatus.Complete
          }),
          discard: () => ({ $status: WorkflowStatus.Discard })
        }
        return handler.handle(
          message,
          workflowState,
          Object.freeze(workflowContext)
        )
      }

    return {
      workflowName: workflow.name,
      description: describeWorkflow(
        `defineWorkflow(${workflow.workflowStateType.name || 'a class with no name'})`,
        workflow.startedByHandlers.map(({ messageType }) => messageType),
        workflow.whenHandlers.map(({ messageType }) => messageType)
      ),
      workflowStateType: workflow.workflowStateType,
      workflowStateName: workflow.name,
      startedBy: new Map(
        workflow.startedByHandlers.map(handler => [
          handler.messageType,
          { invoke: invokerFor(handler), customLookup: handler.customLookup }
        ])
      ),
      when: new Map(
        workflow.whenHandlers.map(handler => [
          handler.messageType,
          { invoke: invokerFor(handler), customLookup: handler.customLookup }
        ])
      )
    }
  }

  private registerFnStartedBy(
    workflow: InitializedWorkflow,
    handlerRegistry: HandlerRegistry
  ): void {
    const { workflowName, workflowStateType } = workflow
    this.logger.debug('Registering started by handlers for workflow', {
      workflowName,
      numHandlers: workflow.startedBy.size
    })
    workflow.startedBy.forEach(
      ({ invoke, customLookup }, messageConstructor) => {
        this.registerWorkflowHandler(
          handlerRegistry,
          workflowName,
          messageConstructor,
          async (message, messageAttributes, context) => {
            if (customLookup) {
              await this.startOrContinueWorkflow(
                message,
                messageAttributes,
                workflow,
                customLookup,
                invoke,
                context
              )
              return
            }
            this.logger.debug('Starting new workflow instance', {
              workflowName,
              messageName: message.$name,
              messageId: messageAttributes.messageId
            })
            await this.dispatchMessageToWorkflowInstance(
              message,
              messageAttributes,
              workflow,
              this.createWorkflowState(workflowStateType),
              invoke,
              context
            )
          }
        )
      }
    )
  }

  /**
   * Handles a message that starts a workflow by a key: with the running instances that have it, as the mapping says, or
   * else with a new one, which is inserted under the key. Instances are looked for by the field rather than by the key,
   * so those saved before the workflow had a key are found too. If another message inserts the key meanwhile, saving
   * throws `WorkflowKeyConflict`, and the retry finds that instance.
   * @throws WorkflowKeyInvalid if the message has no key that can be stored, and it's failed
   */
  private async startOrContinueWorkflow(
    message: Message,
    attributes: MessageAttributes,
    workflow: InitializedWorkflow,
    { lookup, mapsTo, ifRunning, ifCompleted }: WorkflowStartMapping,
    invoke: WorkflowHandlerInvoker,
    context: HandlerContext
  ): Promise<void> {
    const { workflowName, workflowStateType, workflowStateName } = workflow
    const logContext = {
      messageName: message.$name,
      messageId: attributes.messageId,
      workflowName,
      mapsTo
    }
    const lookupResult: unknown = lookup(message, attributes)
    const { value, problem } = resolveWorkflowKeyValue(
      lookupResult,
      this.dependencies.serializer
    )
    if (problem !== undefined) {
      // Ignoring it could lose an order, and a retry can't change what's in the message
      await context.failMessage()
      throw new WorkflowKeyInvalid(workflowName, message.$name, mapsTo, problem)
    }

    const startsNewIfCompleted = ifCompleted === 'startNew'
    const found = await this.workflowStateStore().getWorkflowState({
      workflowStateType,
      field: mapsTo as WorkflowStateQuery['field'],
      value,
      includeCompleted: !startsNewIfCompleted
    })
    const running = found.filter(
      state => state.$status !== WorkflowStatus.Complete
    )

    if (running.length && ifRunning === 'ignore') {
      this.logger.debug(
        'Workflow instance for message is already running. Ignoring.',
        { ...logContext, ...describeInstances(running) }
      )
      return
    }
    if (running.length) {
      await this.dispatchMessageToWorkflowInstances(
        message,
        attributes,
        workflow,
        running,
        invoke,
        context
      )
      return
    }
    if (found.length) {
      this.logger.info(
        'Workflow instance for message has already completed, so it is not started again. Ignoring.',
        {
          ...logContext,
          ...describeInstances(found),
          help:
            "A completed instance keeps its key until it's deleted, so that a late copy of the message can't repeat its" +
            ` work. To start another for the same ${mapsTo}, add ifCompleted: 'startNew' to the mapping of` +
            ` startedBy(${message.$name}).`
        }
      )
      return
    }

    this.logger.debug('Starting new workflow instance', logContext)
    await this.dispatchMessageToWorkflowInstance(
      message,
      attributes,
      workflow,
      // What the lookup returned, rather than the value that's stored, so a Date is still one
      Object.assign(this.createWorkflowState(workflowStateType), {
        [mapsTo]: lookupResult
      }),
      invoke,
      context,
      {
        key: createWorkflowKey(workflowStateName, mapsTo, value),
        replaceCompleted: startsNewIfCompleted
      }
    )
  }

  private registerFnHandles(
    workflow: InitializedWorkflow,
    handlerRegistry: HandlerRegistry
  ): void {
    const { workflowName, workflowStateType } = workflow
    this.logger.debug('Registering handles for workflow', {
      workflowName,
      numHandlers: workflow.when.size
    })

    workflow.when.forEach((handler, messageConstructor) => {
      const messageMapping = handler.customLookup || workflowLookup

      this.registerWorkflowHandler(
        handlerRegistry,
        workflowName,
        messageConstructor,
        async (message, attributes, context) => {
          this.logger.debug('Getting workflow state for message handler', {
            messageName: message.$name,
            messageId: attributes.messageId,
            workflowName
          })
          const lookupResult: unknown = messageMapping.lookup(
            message,
            attributes
          )
          const lookupValue = toPersistedLookupValue(
            lookupResult,
            this.dependencies.serializer
          )
          const storedWorkflowState =
            lookupValue !== undefined
              ? await this.workflowStateStore().getWorkflowState({
                  workflowStateType,
                  field: messageMapping.mapsTo,
                  value: lookupValue,
                  includeCompleted: false
                })
              : []

          if (!storedWorkflowState.length) {
            // Read in the message's transaction too, so a miss doesn't wait for a second connection while the
            // transaction holds one
            await this.ignoreUnmatchedMessage(this.workflowStateStore(), {
              message,
              attributes,
              workflowName,
              workflowStateType,
              mapsTo: messageMapping.mapsTo,
              ifNotFound: messageMapping.ifNotFound,
              lookupResult,
              lookupValue
            })
            return
          }

          await this.dispatchMessageToWorkflowInstances(
            message,
            attributes,
            workflow,
            storedWorkflowState,
            handler.invoke,
            context
          )
        }
      )
    })
  }

  /**
   * Runs a workflow handler for each of the stored workflow instances that a message was found to be for
   * @throws the error of the instance that failed, or a `HandlerDispatchRejected` if several did
   */
  private async dispatchMessageToWorkflowInstances(
    message: Message,
    attributes: MessageAttributes,
    workflow: InitializedWorkflow,
    storedWorkflowState: WorkflowState[],
    invoke: WorkflowHandlerInvoker,
    context: HandlerContext
  ): Promise<void> {
    const workflowState = storedWorkflowState.map(state =>
      this.toWorkflowState(state, workflow.workflowStateType)
    )
    const handlerResults = await Promise.allSettled(
      workflowState.map(async state =>
        this.dispatchMessageToWorkflowInstance(
          message,
          attributes,
          workflow,
          state,
          invoke,
          context
        )
      )
    )
    const reasons = handlerResults
      .filter(r => r.status === 'rejected')
      .map(r => (r as PromiseRejectedResult).reason as Error)
    if (reasons.length === 1) {
      // Already names the workflow, and the bus lists it with the message's other handler failures
      throw reasons[0]
    }
    if (reasons.length) {
      throw new HandlerDispatchRejected(reasons)
    }
  }

  /**
   * Logs a message that found no running workflow instance, which is then ignored. A message for an instance that
   * has completed, such as a timeout that arrives after the step it guards, is expected, so it's logged at debug.
   * One that matches no instance at all may be misrouted or mapped wrongly, so it's logged as a warning. So is one
   * whose lookup value has the wrong type. It isn't failed: retrying can't change what's in the message, and an error
   * would also fail the message's other handlers. With `ifNotFound: 'retry'`, one that matches no completed instance is.
   * @param store where to look for completed instances: the message's transaction or the persistence
   * @param unmatched the message, and the workflow and mapping it found no running instance with
   * @throws WorkflowInstanceNotFound if the mapping says to retry the message
   */
  private async ignoreUnmatchedMessage(
    store: Pick<Persistence, 'getWorkflowState'>,
    unmatched: UnmatchedWorkflowMessage
  ): Promise<void> {
    const {
      message,
      attributes,
      workflowName,
      workflowStateType,
      mapsTo,
      ifNotFound,
      lookupResult,
      lookupValue
    } = unmatched
    const logContext = {
      messageName: message.$name,
      messageId: attributes.messageId,
      workflowName,
      mapsTo
    }

    if (
      lookupValue === undefined &&
      ![undefined, null, ''].includes(lookupResult as string | null | undefined)
    ) {
      this.logger.warn(
        "A workflow message's lookup value has a type that no workflow instance is found by. Ignoring.",
        {
          ...logContext,
          lookupValueType: describeType(lookupResult),
          help:
            `The lookup of ${workflowName} returned a value of type ${describeType(lookupResult)} to match against` +
            ` ${mapsTo}. It must return a string, finite number, bigint, boolean or Date that the serializer writes as` +
            ` a string, number or boolean.`
        }
      )
      return
    }

    // Only read on a miss, so a message for a running instance costs no extra query, and only with a value to find
    const workflowState =
      lookupValue !== undefined
        ? await store.getWorkflowState({
            workflowStateType,
            field: mapsTo,
            value: lookupValue,
            includeCompleted: true
          })
        : []
    // An instance that started since the first query is running, not completed, so it doesn't count
    const completed = workflowState.filter(
      state => state.$status === WorkflowStatus.Complete
    )
    if (
      ifNotFound === 'retry' &&
      lookupValue !== undefined &&
      // One that started since the first query hasn't been given the message, so that's retried too
      (!completed.length || completed.length < workflowState.length)
    ) {
      throw new WorkflowInstanceNotFound(workflowName, message.$name, mapsTo)
    }

    if (completed.length) {
      const { instances, workflowIds } = describeInstances(completed)
      this.logger.debug(
        'Workflow instance for message has already completed. Ignoring.',
        { ...logContext, completedInstances: instances, workflowIds }
      )
    } else {
      const lookupValueType =
        lookupValue !== undefined ? describeType(lookupResult) : undefined
      this.logger.warn('No workflow instance found for message. Ignoring.', {
        ...logContext,
        lookupValueType,
        help:
          `Check that the message was meant for ${workflowName}, and that its lookup returns the ${mapsTo}` +
          ` of an instance` +
          (lookupValueType
            ? `, with the type it has in the state: it returned a value of type ${lookupValueType}`
            : '') +
          `. With the default mapping, only messages sent from the workflow, or from handlers of the` +
          ` messages it sent, carry its workflowId.`
      })
    }
  }

  /**
   * Registers a handler for a workflow, named after the workflow so that handler middleware gets it as `handlerName`
   */
  private registerWorkflowHandler(
    handlerRegistry: HandlerRegistry,
    workflowName: string,
    messageType: MessageDeclaration<Message>,
    handler: FunctionHandler<Message>
  ): void {
    // It also waits for the persistence. Only the user's function that it calls is the user's code.
    const busWork: FunctionHandler<Message> = async (...args) =>
      this.dependencies.workInProgress.runBusWork(async () => handler(...args))
    handlerRegistry.register(
      messageType,
      Object.defineProperty(busWork, 'name', { value: workflowName })
    )
  }

  private createWorkflowState<TWorkflowState extends WorkflowState>(
    workflowStateType: ClassConstructor<TWorkflowState>
  ) {
    const data = new workflowStateType()
    data.$version = 0
    data.$status = WorkflowStatus.Running
    data.$workflowId = randomUUID()
    this.logger.debug('Created new workflow state', {
      workflowId: data.$workflowId,
      workflowStateType
    })
    return data
  }

  /**
   * Creates a new handling context for a single workflow. This is used so
   * that the `workflowId` is attached to outgoing messages in sticky
   * attributes. This allows message chains to be automatically mapped
   * back to the workflow if handled.
   */
  private buildWorkflowHandlingContext(
    workflowState: WorkflowState
  ): TransportMessage<unknown> {
    this.logger.debug('Starting new workflow handling context', {
      workflowId: workflowState.$workflowId
    })
    const handlingContext = this.messageHandlingContext.get()!
    // Copy only what changes. A deep clone would throw on a transport `raw` message that can't be cloned.
    return {
      ...handlingContext,
      attributes: {
        ...handlingContext.attributes,
        stickyAttributes: {
          ...handlingContext.attributes.stickyAttributes,
          workflowId: workflowState.$workflowId
        }
      }
    }
  }

  /**
   * Runs a workflow handler for one workflow instance in a handling context of its own
   * @param insert the key to insert a new instance with, if the workflow has one
   * @throws WorkflowHandlerFailed if the handler throws or the state it returns can't be saved
   */
  private async dispatchMessageToWorkflowInstance(
    message: Message,
    attributes: MessageAttributes,
    workflow: InitializedWorkflow,
    workflowState: WorkflowState,
    invoke: WorkflowHandlerInvoker,
    context: HandlerContext,
    insert?: InsertWorkflowStateOptions
  ): Promise<void> {
    const { workflowName } = workflow
    const immutableWorkflowState = Object.freeze({ ...workflowState })
    // Extend the current message handling context, and augment with workflow-specific context data
    const workflowContext = this.buildWorkflowHandlingContext(
      immutableWorkflowState
    )
    try {
      // A scope of its own, so without withOutbox() its messages are only sent early when its own state was saved
      await this.unitOfWorkContext.runInScope(
        { name: `${workflowName} ${immutableWorkflowState.$workflowId}` },
        async () =>
          this.messageHandlingContext.run(
            workflowContext,
            async () => {
              await this.dispatchMessageToWorkflow(
                message,
                attributes,
                workflow,
                immutableWorkflowState,
                invoke,
                context,
                insert
              )
            },
            true
          )
      )
    } catch (error) {
      throw new WorkflowHandlerFailed(
        workflowName,
        immutableWorkflowState.$workflowId,
        message.$name,
        error
      )
    }
  }

  private async dispatchMessageToWorkflow(
    message: Message,
    attributes: MessageAttributes,
    { workflowName, workflowStateType, keyField }: InitializedWorkflow,
    immutableWorkflowState: WorkflowState,
    invoke: WorkflowHandlerInvoker,
    context: HandlerContext,
    insert: InsertWorkflowStateOptions | undefined
  ) {
    this.logger.debug('Dispatching message to workflow', {
      messageName: message.$name,
      messageId: attributes.messageId,
      workflowName
    })

    const workflowStateOutput =
      await this.dependencies.workInProgress.runUserCode(async () =>
        invoke(message, immutableWorkflowState, attributes, context)
      )

    if (this.messageLifecycleContext.isFailedOrReturned()) {
      // The message will be dead-lettered or handled again, so saving the state would get ahead of it
      this.logger.debug(
        'Message was failed or returned, so the workflow state changes will not be persisted',
        { workflowId: immutableWorkflowState.$workflowId, workflowName }
      )
    } else {
      const updatedWorkflowState = applyWorkflowStateChange(
        immutableWorkflowState,
        workflowStateOutput,
        workflowStateType,
        keyField === undefined
          ? undefined
          : {
              workflowName,
              mapsTo: keyField,
              serializer: this.dependencies.serializer
            }
      )
      if (!updatedWorkflowState) {
        this.logger.debug(
          'Workflow step discarded its changes or made none. State changes will not be persisted',
          {
            workflowId: immutableWorkflowState.$workflowId,
            workflowName,
            discarded: workflowStateOutput?.$status === WorkflowStatus.Discard
          }
        )
        return
      }
      this.logger.debug(
        'Changes detected in workflow state and will be persisted.',
        {
          workflowId: immutableWorkflowState.$workflowId,
          workflowName
        }
      )

      await this.persist(updatedWorkflowState, insert)
    }
  }

  /**
   * Restores workflow state read from the persistence with this bus' serializer and message types, so a
   * persistence shared with other buses doesn't need either
   */
  private toWorkflowState(
    storedWorkflowState: WorkflowState,
    workflowStateConstructor: ClassConstructor<WorkflowState>
  ): WorkflowState {
    return this.dependencies.serializer.toClass(
      storedWorkflowState,
      workflowStateConstructor,
      this.dependencies.messageTypes
    )
  }

  /**
   * Where the workflow state of the message being handled is read and saved: its transaction, on a bus configured
   * with `withOutbox()`, or a store that holds the saves until its outbox is flushed. Outside the handling of a
   * message, the persistence.
   */
  private workflowStateStore(): WorkflowStateStore {
    return this.unitOfWorkContext.get() ?? this.persistence
  }

  private async persist(
    data: WorkflowState,
    insert: InsertWorkflowStateOptions | undefined
  ) {
    this.unrestoredValueWarning.checkSavedState(data)
    // The persistence stores plain JSON values, so it doesn't need this bus' serializer
    const plainWorkflowState = this.dependencies.serializer.toPlain(
      data
    ) as WorkflowState
    const store = this.workflowStateStore()
    if (!insert) {
      await store.saveWorkflowState(plainWorkflowState)
    } else if (store.insertWorkflowState) {
      await store.insertWorkflowState(plainWorkflowState, insert)
    } else {
      // initialize() checked one transaction, but nothing makes a persistence begin the same kind each time
      throw new WorkflowKeysNotSupported(
        this.persistence.constructor.name,
        WorkflowKeysNotSupportedReason.NotImplementedInTransaction
      )
    }
    this.logger.debug('Workflow state saved', {
      workflowId: data.$workflowId
    })
  }
}
