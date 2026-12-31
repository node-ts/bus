import {
  Message,
  MessageAttributes,
  messageSchemaOf,
  StandardSchema
} from '@node-ts/bus-messages'
import { HandlerContext } from '../handler'
import { applyMessageSchema } from '../serialization/apply-message-schema'
import { ClassConstructor } from '../util'
import { randomUUID } from '../util/node-builtins'
import {
  FunctionWorkflow,
  MessageWorkflowMapping,
  Workflow,
  WorkflowHandlerResult,
  WorkflowInstanceNotFound,
  WorkflowKeyInvalid,
  WorkflowStartMapping,
  WorkflowState,
  WorkflowStatus
} from '../workflow'
import { applyWorkflowStateChange } from '../workflow/apply-workflow-state-change'
import { configureClassWorkflow } from '../workflow/configure-class-workflow'
import {
  FunctionWorkflowDefinition,
  isFunctionWorkflow
} from '../workflow/function-workflow-definition'
import { resolveKeyField } from '../workflow/resolve-key-field'
import { resolveKeyedStart } from '../workflow/resolve-keyed-start'
import { toPersistedLookupValue } from '../workflow/to-persisted-lookup-value'
import { resolveWorkflowKeyValue } from '../workflow/workflow-key'
import {
  createRecordingHandlerContext,
  withTypedAccess
} from './create-recording-handler-context'
import { createRecordingWorkflowContext } from './create-recording-workflow-context'
import {
  InvalidTimeAdvance,
  MessageNotHandledByWorkflow,
  WorkflowFactoryMissing
} from './error'
import { RecordedMessage } from './recorded-message'
import { RecordingHandlerContext } from './recording-handler-context'
import { ScheduledMessage } from './scheduled-message'
import { TEST_RETURN_ADDRESS } from './test-return-address'
import { WorkflowScenario } from './workflow-scenario'
import { WorkflowScenarioOptions } from './workflow-scenario-options'
import { WorkflowScenarioResult } from './workflow-scenario-result'

/**
 * Prepares a call of one handler of the workflow under test: the recording context it's called with, which can be
 * read even when the handler throws, and the call itself
 */
type ScenarioHandler<TWorkflowState extends WorkflowState> = (
  message: Message,
  workflowState: Readonly<TWorkflowState>,
  attributes: MessageAttributes
) => {
  context: RecordingHandlerContext
  invoke: () => Promise<WorkflowHandlerResult<TWorkflowState>>
}

/**
 * How a delivered message whose handler threw was settled, which `advanceTime()` reads to decide whether to retry it
 */
interface ThrownSettlement {
  messageFailed: boolean
}

/**
 * The handlers of the workflow under test by message name, whichever way it was declared
 */
interface ScenarioWorkflow<TWorkflowState extends WorkflowState> {
  name: string
  workflowStateType: ClassConstructor<TWorkflowState>
  /**
   * The field of the state that holds the workflow's key, if it has one
   */
  keyField: string | undefined
  startedBy: Map<
    string,
    {
      handle: ScenarioHandler<TWorkflowState>
      schema: StandardSchema<any, object> | undefined
      mapping: WorkflowStartMapping | undefined
    }
  >
  when: Map<
    string,
    {
      handle: ScenarioHandler<TWorkflowState>
      schema: StandardSchema<any, object> | undefined
      mapping: MessageWorkflowMapping | undefined
    }
  >
}

/**
 * A scheduled message, with the attributes it's delivered with
 */
interface PendingMessage {
  scheduled: ScheduledMessage
  attributes: MessageAttributes
}

const readFunctionWorkflow = <TWorkflowState extends WorkflowState>(
  workflow: FunctionWorkflowDefinition<TWorkflowState>,
  contextOverrides: Partial<HandlerContext>
): ScenarioWorkflow<TWorkflowState> => {
  const handlerOf =
    (
      handler: Pick<
        FunctionWorkflowDefinition<TWorkflowState>['whenHandlers'][number],
        'handle'
      >
    ): ScenarioHandler<TWorkflowState> =>
    (message, workflowState, attributes) => {
      const context = createRecordingWorkflowContext<TWorkflowState>(
        {
          replyTo: attributes.replyTo,
          ...contextOverrides,
          attributes
        },
        message.$name
      )
      return {
        context,
        invoke: async () => handler.handle(message, workflowState, context)
      }
    }

  return {
    name: workflow.name,
    workflowStateType: workflow.workflowStateType,
    keyField: resolveKeyField(
      workflow.name,
      workflow.startedByHandlers.map(
        ({ messageType, customLookup }) => [messageType, customLookup] as const
      ),
      workflow.whenHandlers.map(
        ({ messageType, customLookup }) => [messageType, customLookup] as const
      )
    ),
    startedBy: new Map(
      workflow.startedByHandlers.map(handler => [
        handler.messageType.NAME,
        {
          handle: handlerOf(handler),
          schema: messageSchemaOf(handler.messageType),
          mapping: handler.customLookup
        }
      ])
    ),
    when: new Map(
      workflow.whenHandlers.map(handler => [
        handler.messageType.NAME,
        {
          handle: handlerOf(handler),
          schema: messageSchemaOf(handler.messageType),
          mapping: handler.customLookup
        }
      ])
    )
  }
}

const readClassWorkflow = <TWorkflowState extends WorkflowState>(
  workflowType: ClassConstructor<Workflow<TWorkflowState>>,
  createWorkflow: (() => Workflow<TWorkflowState>) | undefined,
  contextOverrides: Partial<HandlerContext>
): ScenarioWorkflow<TWorkflowState> => {
  // Constructed with no arguments, its dependencies would be undefined and fail in a handler, far from the cause
  if (!createWorkflow && workflowType.length > 0) {
    throw new WorkflowFactoryMissing(workflowType.name)
  }
  const create = createWorkflow ?? (() => new workflowType())
  // Read as the bus reads it, without creating the workflow
  const { mapper, workflowStateType } = configureClassWorkflow(workflowType)

  // A new workflow handles each message, as on a bus
  const handlerOf =
    (handlerName: string): ScenarioHandler<TWorkflowState> =>
    (message, workflowState, attributes) => {
      const context = createRecordingHandlerContext(
        {
          correlationId: attributes.correlationId,
          replyTo: attributes.replyTo,
          ...contextOverrides
        },
        message.$name
      )
      return {
        context,
        invoke: async () => {
          const workflow = create()
          const handler = (
            workflow as unknown as Record<
              string,
              (
                ...args: unknown[]
              ) =>
                | WorkflowHandlerResult<TWorkflowState>
                | Promise<WorkflowHandlerResult<TWorkflowState>>
            >
          )[handlerName]
          return handler.call(
            workflow,
            message,
            workflowState,
            attributes,
            context
          )
        }
      }
    }

  return {
    name: workflowType.name,
    workflowStateType,
    keyField: resolveKeyField(
      workflowType.name,
      Array.from(
        mapper.onStartedBy,
        ([messageType, { customLookup }]) =>
          [messageType, customLookup] as const
      ),
      Array.from(
        mapper.onWhen,
        ([messageType, { customLookup }]) =>
          [messageType, customLookup] as const
      )
    ),
    startedBy: new Map(
      Array.from(
        mapper.onStartedBy,
        ([messageType, { workflowHandler, customLookup }]) => [
          messageType.NAME,
          {
            handle: handlerOf(workflowHandler),
            schema: messageSchemaOf(messageType),
            mapping: customLookup
          }
        ]
      )
    ),
    when: new Map(
      Array.from(
        mapper.onWhen,
        ([messageType, { workflowHandler, customLookup }]) => [
          messageType.NAME,
          {
            handle: handlerOf(workflowHandler),
            schema: messageSchemaOf(messageType),
            mapping: customLookup
          }
        ]
      )
    )
  }
}

/**
 * Whether a field of the scenario's workflow instance has a value. The state isn't serialized, so its field is converted
 * as a persistence would have stored it.
 */
const hasFieldValue = (
  workflowState: WorkflowState | undefined,
  field: string,
  value: ReturnType<typeof toPersistedLookupValue>
): boolean =>
  workflowState !== undefined &&
  value !== undefined &&
  value ===
    toPersistedLookupValue(
      (workflowState as unknown as Record<string, unknown>)[field]
    )

/**
 * When a message sent with `deliverAfter` or `deliverAt` is due, or `undefined` if it's sent straight away
 */
const dueAtOf = (
  recorded: RecordedMessage,
  now: number
): number | undefined => {
  if (recorded.options.deliverAt) {
    return recorded.options.deliverAt.getTime()
  }
  if (recorded.options.deliverAfter !== undefined) {
    return now + recorded.options.deliverAfter
  }
  return undefined
}

/**
 * The attributes the bus sends a message from a workflow handler with: a correlation id, the handled message's own
 * or a new one, its sticky attributes with the workflow's id, and the bus' return address
 */
const outgoingAttributes = (
  { options }: RecordedMessage,
  handled: MessageAttributes,
  workflowId: string
): MessageAttributes => {
  const attributes: MessageAttributes = {
    correlationId:
      options.correlationId || handled.correlationId || randomUUID(),
    attributes: options.attributes ?? {},
    stickyAttributes: {
      ...handled.stickyAttributes,
      workflowId,
      ...options.stickyAttributes
    }
  }
  // Passing replyTo, even as undefined, replaces the bus' return address
  const replyTo = Object.hasOwn(options, 'replyTo')
    ? options.replyTo
    : TEST_RETURN_ADDRESS
  if (replyTo) {
    attributes.replyTo = replyTo
  }
  return attributes
}

/**
 * Creates a scenario that runs a workflow in a unit test, without a bus, transport or persistence. It works with
 * class workflows and workflows declared with `defineWorkflow`.
 *
 * The scenario follows one workflow instance. `when()` delivers a message to it and returns what the handler sent,
 * published and replied with, and the state as the bus would have saved it. `given()` sets the state to start from,
 * and `advanceTime()` moves the scenario's clock on and delivers the messages the workflow sent itself with
 * `deliverAfter` or `deliverAt`, such as timeouts. Messages it sends without a delay aren't delivered: pass them to
 * `when()` to continue the workflow with them.
 *
 * It applies the bus' rules: handlers get a frozen copy of the state, the changes they return are merged over it
 * with `$workflowId`, `$version` and `$name` kept, `complete()` ends the workflow, `discard()` saves nothing, and a
 * handler that fails or returns the message saves and sends nothing. A message declared with a schema is delivered as
 * it's sent, and handlers and lookups get the schema's output. Handlers get recording contexts that check the
 * options of sends, publishes and replies as `handlerContext()` does. The state isn't serialized, so it doesn't
 * check that the workflow state's message types are generated.
 * @param workflow a class that extends `Workflow`, or a workflow declared with `defineWorkflow`
 * @param options how to create a class workflow, members of every handler's context, and when the clock starts
 * @returns the scenario, with no workflow instance yet
 * @throws WorkflowStateNotProvided if a class workflow doesn't declare its state with `mapper.withState()`
 * @throws WorkflowConfigurationFailed if a class workflow's `configureWorkflow()` throws, which is called without
 * creating the workflow, as on a bus
 * @throws WorkflowKeyMisconfigured if the mappings of the workflow's `startedBy` handlers can't be used
 * @throws WorkflowFactoryMissing if a class workflow's constructor takes arguments and `createWorkflow` isn't given
 * @example
 * const scenario = testWorkflow(orderWorkflow)
 * const started = await scenario.when(OrderPlaced({ orderId: '1' }))
 * strictEqual(started.sentOf(ChargeCard)[0].message.orderId, '1')
 *
 * const charged = await scenario.when(CardCharged({ orderId: '1' }))
 * strictEqual(charged.status, WorkflowStatus.Complete)
 * @example
 * const [timedOut] = await testWorkflow(OrderWorkflow).given({ orderId: '1' }).advanceTime(30_000)
 */
export const testWorkflow = <TWorkflowState extends WorkflowState>(
  workflow:
    | FunctionWorkflow<TWorkflowState>
    | ClassConstructor<Workflow<TWorkflowState>>,
  options: WorkflowScenarioOptions<TWorkflowState> = {}
): WorkflowScenario<TWorkflowState> => {
  const contextOverrides = options.context ?? {}
  const scenarioWorkflow: ScenarioWorkflow<TWorkflowState> = isFunctionWorkflow(
    workflow
  )
    ? readFunctionWorkflow(
        workflow as unknown as FunctionWorkflowDefinition<TWorkflowState>,
        contextOverrides
      )
    : readClassWorkflow(
        workflow as ClassConstructor<Workflow<TWorkflowState>>,
        options.createWorkflow,
        contextOverrides
      )
  const { workflowStateType } = scenarioWorkflow

  let instance: Readonly<TWorkflowState> | undefined
  let now = (options.now ?? new Date()).getTime()
  let pending: PendingMessage[] = []

  const handles = (messageName: string): boolean =>
    scenarioWorkflow.startedBy.has(messageName) ||
    scenarioWorkflow.when.has(messageName)

  const enqueue = (messages: PendingMessage[]): void => {
    pending.push(...messages)
    // A stable sort, so messages due at the same time are delivered in the order they were sent
    pending.sort(
      (a, b) => a.scheduled.dueAt.getTime() - b.scheduled.dueAt.getTime()
    )
  }

  const schedule = (
    recorded: RecordedMessage[],
    attributes: MessageAttributes,
    workflowId: string
  ): void => {
    const scheduled: PendingMessage[] = []
    for (const message of recorded) {
      const dueAt = dueAtOf(message, now)
      if (dueAt !== undefined) {
        scheduled.push({
          scheduled: { ...message, dueAt: new Date(dueAt) },
          attributes: outgoingAttributes(message, attributes, workflowId)
        })
      }
    }
    enqueue(scheduled)
  }

  const run = async (
    handle: ScenarioHandler<TWorkflowState>,
    message: Message,
    handledMessage: Message,
    workflowState: TWorkflowState,
    attributes: MessageAttributes,
    thrownSettlement: ThrownSettlement
  ): Promise<WorkflowScenarioResult<TWorkflowState>> => {
    // A copy, as the bus passes handlers, so a handler that changes the state instead of returning changes throws
    const immutableWorkflowState = Object.freeze({ ...workflowState })
    const { context, invoke } = handle(
      handledMessage,
      immutableWorkflowState,
      attributes
    )
    let output: WorkflowHandlerResult<TWorkflowState>
    try {
      output = await invoke()
    } catch (error) {
      // The bus dead-letters a message whose handler failed it, even if the handler then throws
      thrownSettlement.messageFailed = context.messageFailed
      throw error
    }

    const isFailedOrReturned = context.messageFailed || context.messageReturned
    if (!isFailedOrReturned) {
      const savedWorkflowState = applyWorkflowStateChange(
        immutableWorkflowState,
        output,
        workflowStateType,
        scenarioWorkflow.keyField === undefined
          ? undefined
          : {
              workflowName: scenarioWorkflow.name,
              mapsTo: scenarioWorkflow.keyField
            }
      )
      if (savedWorkflowState) {
        // Persistence counts each save in $version
        savedWorkflowState.$version = immutableWorkflowState.$version + 1
        instance = Object.freeze(savedWorkflowState)
      }
      schedule(
        [...context.sent, ...context.published],
        attributes,
        immutableWorkflowState.$workflowId
      )
    }

    return withTypedAccess({
      message,
      handled: true,
      discarded: !!output && output.$status === WorkflowStatus.Discard,
      state: instance,
      status: instance?.$status,
      sent: isFailedOrReturned ? [] : [...context.sent],
      published: isFailedOrReturned ? [] : [...context.published],
      replied: isFailedOrReturned ? [] : [...context.replied],
      messageFailed: context.messageFailed,
      messageReturned: context.messageReturned,
      telemetryFields: context.telemetryFields
    })
  }

  // The bus ignores a message that finds no running instance, such as a timeout for a completed workflow
  const ignore = (message: Message): WorkflowScenarioResult<TWorkflowState> =>
    withTypedAccess({
      message,
      handled: false,
      discarded: false,
      state: instance,
      status: instance?.$status,
      sent: [],
      published: [],
      replied: [],
      messageFailed: false,
      messageReturned: false,
      telemetryFields: {}
    })

  /**
   * Works out which instance a message that starts the workflow goes to, as the bus does
   * @returns the state its handler gets, or `undefined` if the bus ignores the message
   */
  const resolveStartingState = (
    mapping: WorkflowStartMapping | undefined,
    message: Message,
    attributes: MessageAttributes,
    thrownSettlement: ThrownSettlement
  ): TWorkflowState | undefined => {
    const workflowState = new workflowStateType()
    workflowState.$version = 0
    workflowState.$status = WorkflowStatus.Running
    workflowState.$workflowId = randomUUID()
    if (!mapping) {
      return workflowState
    }

    const { mapsTo } = mapping
    const lookupResult: unknown = mapping.lookup(message, attributes)
    const { value, problem } = resolveWorkflowKeyValue(lookupResult)
    if (problem !== undefined) {
      // The bus dead-letters it at once
      thrownSettlement.messageFailed = true
      throw new WorkflowKeyInvalid(
        scenarioWorkflow.name,
        message.$name,
        mapsTo,
        problem
      )
    }
    const start = resolveKeyedStart(
      instance && hasFieldValue(instance, mapsTo, value) ? [instance] : [],
      mapping
    )
    if (start.action !== 'start') {
      return start.action === 'continue' ? start.instances[0] : undefined
    }
    return Object.assign(workflowState, { [mapsTo]: lookupResult })
  }

  const deliver = async (
    message: Message,
    attributes: MessageAttributes,
    thrownSettlement: ThrownSettlement = { messageFailed: false }
  ): Promise<WorkflowScenarioResult<TWorkflowState>> => {
    const startedBy = scenarioWorkflow.startedBy.get(message.$name)
    const when = scenarioWorkflow.when.get(message.$name)
    let handledMessage: Message
    try {
      handledMessage = applyMessageSchema((startedBy ?? when)?.schema, message)
    } catch (error) {
      // The bus dead-letters it at once
      thrownSettlement.messageFailed = true
      throw error
    }

    if (startedBy) {
      const workflowState = resolveStartingState(
        startedBy.mapping,
        handledMessage,
        attributes,
        thrownSettlement
      )
      return workflowState
        ? run(
            startedBy.handle,
            message,
            handledMessage,
            workflowState,
            attributes,
            thrownSettlement
          )
        : ignore(message)
    }

    if (!when) {
      throw new MessageNotHandledByWorkflow(
        scenarioWorkflow.name,
        message.$name
      )
    }
    const { mapping } = when
    const lookupResult: unknown = mapping
      ? mapping.lookup(handledMessage, attributes)
      : attributes.stickyAttributes.workflowId
    const lookupValue = toPersistedLookupValue(lookupResult)
    const mapsTo = mapping?.mapsTo ?? '$workflowId'
    const isForInstance = hasFieldValue(instance, mapsTo, lookupValue)
    if (instance?.$status === WorkflowStatus.Running && isForInstance) {
      return run(
        when.handle,
        message,
        handledMessage,
        instance,
        attributes,
        thrownSettlement
      )
    }
    if (
      mapping?.ifNotFound === 'retry' &&
      lookupValue !== undefined &&
      !isForInstance &&
      // The bus ignores a value that no instance can have as its key
      (mapsTo !== scenarioWorkflow.keyField ||
        resolveWorkflowKeyValue(lookupResult).problem === undefined)
    ) {
      throw new WorkflowInstanceNotFound(
        scenarioWorkflow.name,
        message.$name,
        mapsTo
      )
    }
    return ignore(message)
  }

  const scenario: WorkflowScenario<TWorkflowState> = {
    get state() {
      return instance
    },

    get now() {
      return new Date(now)
    },

    get scheduled() {
      return pending.map(({ scheduled }) => scheduled)
    },

    given: workflowState => {
      instance = Object.freeze(
        Object.assign(
          new workflowStateType(),
          {
            $workflowId: randomUUID(),
            $status: WorkflowStatus.Running,
            $version: 1
          },
          workflowState
        )
      )
      return scenario
    },

    when: async (message, attributes = {}) => {
      const stickyAttributes = attributes.stickyAttributes ?? {}
      // Messages sent from the workflow, and replies to them, carry its id, which the default mapping finds it by
      const isForInstance =
        !!instance &&
        !scenarioWorkflow.startedBy.has(message.$name) &&
        !('workflowId' in stickyAttributes)
      const deliveredAttributes: MessageAttributes = {
        ...attributes,
        attributes: attributes.attributes ?? {},
        stickyAttributes: isForInstance
          ? { ...stickyAttributes, workflowId: instance!.$workflowId }
          : stickyAttributes
      }
      // Messages from a bus that receives carry a return address. Passing replyTo, even as undefined, replaces it.
      if (!Object.hasOwn(attributes, 'replyTo')) {
        deliveredAttributes.replyTo = TEST_RETURN_ADDRESS
      }
      return deliver(message, deliveredAttributes)
    },

    advanceTime: async milliseconds => {
      if (!Number.isFinite(milliseconds) || milliseconds < 0) {
        throw new InvalidTimeAdvance(milliseconds)
      }
      const until = now + milliseconds
      const results: WorkflowScenarioResult<TWorkflowState>[] = []
      // Returned messages are retried, so they're scheduled again, but not delivered again until the clock next moves
      const returned: PendingMessage[] = []
      try {
        // Handlers that run may schedule more messages that are due in time, so take the next due one each time
        while (
          pending.length &&
          pending[0].scheduled.dueAt.getTime() <= until
        ) {
          const [next, ...rest] = pending
          pending = rest
          now = Math.max(now, next.scheduled.dueAt.getTime())
          if (!handles(next.scheduled.message.$name)) {
            continue
          }
          let result: WorkflowScenarioResult<TWorkflowState>
          const thrownSettlement: ThrownSettlement = { messageFailed: false }
          try {
            result = await deliver(
              next.scheduled.message,
              next.attributes,
              thrownSettlement
            )
          } catch (error) {
            // The bus retries a message whose handler throws, so it stays scheduled, unless the handler failed it
            if (!thrownSettlement.messageFailed) {
              returned.push(next)
            }
            throw error
          }
          if (result.messageReturned) {
            returned.push(next)
          }
          results.push(result)
        }
        now = until
      } finally {
        enqueue(returned)
      }
      return results
    }
  }
  return scenario
}
