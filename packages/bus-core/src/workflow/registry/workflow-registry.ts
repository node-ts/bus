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
  Persistence
} from '../persistence'
import { resolveKeyField } from '../resolve-key-field'
import { Workflow } from '../workflow'
import { WorkflowContext } from '../workflow-context'
import { WorkflowState, WorkflowStatus } from '../workflow-state'
import { WorkflowHandlerResult } from '../workflow-state-change'
import { WorkflowHandlerFn } from './workflow-handler-fn'
import {
  FindableWorkflow,
  WorkflowInstanceFinder
} from './workflow-instance-finder'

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
interface InitializedWorkflow extends WorkflowHandlers, FindableWorkflow {
  keyField: string | undefined
}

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
  private instanceFinder: WorkflowInstanceFinder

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
    this.instanceFinder = new WorkflowInstanceFinder(
      this.logger,
      dependencies.serializer,
      () => this.workflowStateStore()
    )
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
        Array.from(
          workflowHandlers.when,
          ([message, { customLookup }]) => [message, customLookup] as const
        )
      )
      if (keyField !== undefined) {
        assertWorkflowKeysSupported(
          this.persistence,
          this.persistence.constructor.name,
          workflowHandlers.workflowName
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
            const keyed = customLookup
              ? await this.instanceFinder.findToStart(
                  message,
                  messageAttributes,
                  workflow,
                  customLookup,
                  async () => context.failMessage()
                )
              : undefined
            if (keyed?.action === 'ignore') {
              return
            }
            if (keyed?.action === 'continue') {
              await this.dispatchMessageToWorkflowInstances(
                message,
                messageAttributes,
                workflow,
                keyed.instances,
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
              Object.assign(
                this.createWorkflowState(workflowStateType),
                keyed?.initialState
              ),
              invoke,
              context,
              keyed?.insert
            )
          }
        )
      }
    )
  }

  private registerFnHandles(
    workflow: InitializedWorkflow,
    handlerRegistry: HandlerRegistry
  ): void {
    const { workflowName } = workflow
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
          const storedWorkflowState = await this.instanceFinder.findToHandle(
            message,
            attributes,
            workflow,
            messageMapping
          )
          if (!storedWorkflowState.length) {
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

      await this.persist(updatedWorkflowState, workflowName, insert)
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
    workflowName: string,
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
    } else {
      // initialize() checked one transaction, but nothing makes a persistence begin the same kind each time
      assertWorkflowKeysSupported(
        store,
        this.persistence.constructor.name,
        workflowName,
        store !== this.persistence
      )
      await store.insertWorkflowState!(plainWorkflowState, insert)
    }
    this.logger.debug('Workflow state saved', {
      workflowId: data.$workflowId
    })
  }
}
