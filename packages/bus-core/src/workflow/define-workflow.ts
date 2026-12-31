import {
  Message,
  MessageAttributes,
  MessageDeclaration
} from '@node-ts/bus-messages'
import { getMessageName } from '../handler/get-message-name'
import {
  WorkflowAlreadyHandlesMessage,
  WorkflowAlreadyStartedByMessage,
  WorkflowDoesNotHandleMessage,
  WorkflowKeyMisconfigured
} from './error'
import {
  FunctionWorkflowDefinition,
  FunctionWorkflowHandler
} from './function-workflow-definition'
import { getWorkflowStateName } from './get-workflow-state-name'
import {
  CheckedStartingState,
  CheckedStartOptions,
  CheckedWhenOptions,
  CheckedWorkflowMapping,
  KeyedStartState,
  MessageWorkflowMapping,
  WorkflowStartMapping
} from './message-workflow-mapping'
import { WorkflowContext } from './workflow-context'
import { WorkflowState, WorkflowStateConstructor } from './workflow-state'
import {
  CheckedWorkflowHandler,
  WorkflowHandlerResult
} from './workflow-state-change'

/**
 * A handler of a workflow declared with `defineWorkflow`. Its parameters are checked bivariantly, like a method's,
 * so a handler that annotates its context with narrower attributes, such as
 * `WorkflowContext<OrderState, MessageAttributes<{ tenantId: string }>>`, is still a handler.
 * @param message The message that was received
 * @param workflowState The current, read-only state of the workflow instance. In a `startedBy` handler it's the new
 * state, with only `$workflowId`, `$status` and `$version` set, and the key if it has a mapping.
 * @param context Sends and publishes through the bus that received the message, has the message's attributes, and
 * ends the workflow with `complete()` or `discard()`
 * @returns Changes to the workflow state to save, or nothing to leave it unchanged
 * @example
 * const charged: WorkflowHandlerFunction<CardCharged, OrderState> = (_message, _state, ctx) =>
 *   ctx.complete({ charged: true })
 */
export type WorkflowHandlerFunction<
  TMessage extends Message,
  TWorkflowState extends WorkflowState,
  TMessageAttributes extends MessageAttributes = MessageAttributes
> = {
  bivarianceHack(
    message: TMessage,
    workflowState: Readonly<TWorkflowState>,
    context: WorkflowContext<TWorkflowState, TMessageAttributes>
  ):
    | WorkflowHandlerResult<TWorkflowState>
    | Promise<WorkflowHandlerResult<TWorkflowState>>
}['bivarianceHack']

/**
 * A handler of a workflow declared with `defineWorkflow`, as returned by `startedByHandler` and `whenHandler` to
 * call it directly, such as in a test
 * @param message The message to handle
 * @param workflowState The current workflow state
 * @param context The workflow context, such as one from `workflowContext()` in a test
 * @returns Changes to the workflow state to save, or nothing to leave it unchanged
 */
export type WorkflowHandlerCall<
  TMessage extends Message,
  TWorkflowState extends WorkflowState
> = {
  bivarianceHack(
    message: TMessage,
    workflowState: Readonly<TWorkflowState>,
    context: WorkflowContext<TWorkflowState>
  ): Promise<WorkflowHandlerResult<TWorkflowState>>
}['bivarianceHack']

/**
 * A `startedBy` handler with a mapping, which decides the type of the state it gets. Bivariant, like
 * `WorkflowHandlerFunction`. `CheckedStartingState` checks the state.
 */
type KeyedStartHandlerFunction<
  TMessage extends Message,
  TWorkflowState extends WorkflowState,
  TMapping
> = {
  bivarianceHack(
    message: TMessage,
    workflowState: KeyedStartState<TWorkflowState, TMapping>,
    context: WorkflowContext<TWorkflowState>
  ):
    | WorkflowHandlerResult<TWorkflowState>
    | Promise<WorkflowHandlerResult<TWorkflowState>>
}['bivarianceHack']

declare const handledMessages: unique symbol

/**
 * The messages of a workflow that has no handlers yet. Only exists in the types. It isn't `never`, since a
 * `FunctionWorkflow<State, never>` couldn't be passed where a `FunctionWorkflow<State>` is wanted.
 */
export interface NoMessages extends Message {
  readonly [handledMessages]: never
}

/**
 * A workflow declared with `defineWorkflow`. Each `startedBy` and `when` returns a new workflow with the handler
 * added, so a workflow can be built up step by step and registered with `withWorkflow()`.
 *
 * What a handler returns is checked against the workflow state: fields of the wrong type, and fields at any depth
 * that aren't in the state, don't compile. See `CheckedWorkflowHandler` for what can't be checked.
 * @typeParam TWorkflowState The workflow's state
 * @typeParam TMessages The messages the workflow handles, collected by `startedBy` and `when`, so `withWorkflow()` can
 * check them. Without it, as in an annotation, they aren't known, and only a bus with message types takes the workflow.
 */
export interface FunctionWorkflow<
  TWorkflowState extends WorkflowState,
  TMessages extends Message = any
> {
  /**
   * Only exists in the types. Without it, the compiler would take workflows of different messages for the same type,
   * and an array of them would only keep the messages of one. Taking and returning `TMessages` keeps them apart there
   * even when one message has all the fields of the other. A variable can still be assigned a workflow that handles such
   * a message too, unless their `$name`s are literals, as `static readonly NAME` with `readonly $name` makes them.
   */
  readonly [handledMessages]?: (messages: TMessages) => TMessages

  /**
   * The name of the workflow, which is the `$name` of its state
   */
  readonly name: string

  /**
   * The class of the workflow's state
   */
  readonly workflowStateType: WorkflowStateConstructor<TWorkflowState>

  /**
   * Starts an instance of the workflow for the key that `mapping` finds in `message`, unless it has one already. The
   * persistence keeps the key unique, so copies of a message, or different messages that start the workflow, never start
   * two. `bus provision` creates what that takes.
   *
   * A completed instance keeps its key until it's deleted, unless `ifCompleted` is `startNew`. An instance that was saved
   * before the workflow had a key is found by the field too.
   *
   * Use it with `withOutbox()`. Without that, the state is saved before the messages the handler sent. If the broker then
   * refuses one, or the process stops in between, the message is retried, finds the instance, and with
   * `ifRunning: 'ignore'` never sends it.
   * @param message The message that starts the workflow: a message class, or a definition from `defineCommand` or
   * `defineEvent`
   * @param mapping Which field of the state holds the key, how to find its value in `message`, and what to do when the
   * key's instance is running or has completed. Either all of a workflow's `startedBy` have one, or none.
   * @param handler Handles `message`. The state it gets has the key. With `ifRunning: 'continue'` it may be that of a
   * running instance, whose `$version` is 1 or more, so other fields may or may not be set.
   * @returns A new workflow with the handler added
   * @throws WorkflowAlreadyStartedByMessage if the workflow is already started by `message`
   * @throws WorkflowKeyMisconfigured if `mapping` or `handler` is missing
   * @example
   * defineWorkflow(OrderState).startedBy(
   *   OrderPlaced,
   *   { lookup: message => message.orderId, mapsTo: 'orderId', ifRunning: 'ignore' },
   *   async (_message, state, ctx) => ctx.send(ChargeCard({ orderId: state.orderId }))
   * )
   */
  startedBy<
    TMessage extends Message,
    const TMapping extends WorkflowStartMapping<TMessage, TWorkflowState>,
    THandler extends KeyedStartHandlerFunction<
      TMessage,
      TWorkflowState,
      TMapping
    >
  >(
    message: MessageDeclaration<TMessage>,
    mapping: TMapping &
      CheckedWorkflowMapping<TMapping, TWorkflowState> &
      CheckedStartOptions<TMapping>,
    handler: THandler &
      CheckedWorkflowHandler<THandler, TWorkflowState> &
      CheckedStartingState<THandler, TWorkflowState, TMapping>
  ): FunctionWorkflow<TWorkflowState, Exclude<TMessages, NoMessages> | TMessage>

  /**
   * Starts a new instance of the workflow each time `message` is handled.
   *
   * Messages are delivered at least once and starts aren't deduplicated, so a `message` that's retried after the
   * new workflow state was saved starts a second workflow instance. Pass a mapping too, to start one instance for each
   * key.
   * @param message The message that starts the workflow: a message class, or a definition from `defineCommand` or
   * `defineEvent`
   * @param handler Handles `message`, and returns the initial workflow state
   * @returns A new workflow with the handler added
   * @throws WorkflowAlreadyStartedByMessage if the workflow is already started by `message`
   * @example
   * defineWorkflow(OrderState).startedBy(OrderPlaced, async (message, _state, ctx) => {
   *   await ctx.send(ChargeCard({ orderId: message.orderId }))
   *   return { orderId: message.orderId }
   * })
   */
  startedBy<
    TMessage extends Message,
    THandler extends WorkflowHandlerFunction<TMessage, TWorkflowState>
  >(
    message: MessageDeclaration<TMessage>,
    handler: THandler & CheckedWorkflowHandler<THandler, TWorkflowState>
  ): FunctionWorkflow<TWorkflowState, Exclude<TMessages, NoMessages> | TMessage>

  /**
   * Dispatches `message` to the running instances of the workflow that have the `workflowId` sticky attribute of
   * the message. Messages sent from the workflow, and replies to them, carry it.
   * @param message The message to handle: a message class, or a definition from `defineCommand` or `defineEvent`
   * @param handler Handles `message`
   * @returns A new workflow with the handler added
   * @throws WorkflowAlreadyHandlesMessage if the workflow already handles `message`
   * @example
   * defineWorkflow(OrderState)
   *   .startedBy(OrderPlaced, ...)
   *   .when(CardCharged, (_message, _state, ctx) => ctx.complete({ charged: true }))
   */
  when<
    TMessage extends Message,
    THandler extends WorkflowHandlerFunction<TMessage, TWorkflowState>
  >(
    message: MessageDeclaration<TMessage>,
    handler: THandler & CheckedWorkflowHandler<THandler, TWorkflowState>
  ): FunctionWorkflow<TWorkflowState, Exclude<TMessages, NoMessages> | TMessage>

  /**
   * Dispatches `message` to the running instances of the workflow that `mapping` finds
   * @param message The message to handle: a message class, or a definition from `defineCommand` or `defineEvent`
   * @param mapping Finds the workflow instances whose `mapsTo` field matches the value `lookup` returns for
   * `message`. `mapsTo` must be a field of the workflow state. When the state is a generic type parameter, declare
   * the mapping as a `MessageWorkflowMapping`, as the lookup can't be type-checked otherwise. A message that can arrive
   * before the instance is started needs `ifNotFound: 'retry'`.
   * @param handler Handles `message`
   * @returns A new workflow with the handler added
   * @throws WorkflowAlreadyHandlesMessage if the workflow already handles `message`
   * @example
   * defineWorkflow(OrderState)
   *   .startedBy(OrderPlaced, ...)
   *   .when(CardCharged, { lookup: m => m.orderId, mapsTo: 'orderId' }, (_message, _state, ctx) =>
   *     ctx.complete({ charged: true })
   *   )
   */
  when<
    TMessage extends Message,
    THandler extends WorkflowHandlerFunction<TMessage, TWorkflowState>,
    TMapping extends MessageWorkflowMapping<TMessage, TWorkflowState>
  >(
    message: MessageDeclaration<TMessage>,
    mapping: TMapping &
      CheckedWorkflowMapping<TMapping, TWorkflowState> &
      CheckedWhenOptions<TMapping>,
    handler: THandler & CheckedWorkflowHandler<THandler, TWorkflowState>
  ): FunctionWorkflow<TWorkflowState, Exclude<TMessages, NoMessages> | TMessage>

  /**
   * Gets the `startedBy` handler of `message`, typed by the message, to call it directly in a test
   * @param message The message the workflow is started by
   * @returns The handler
   * @throws WorkflowDoesNotHandleMessage if the workflow isn't started by `message`
   * @example
   * const result = await orderWorkflow.startedByHandler(OrderPlaced)(OrderPlaced({ orderId: '1' }), state, workflowContext())
   */
  startedByHandler<TMessage extends Message>(
    message: MessageDeclaration<TMessage>
  ): WorkflowHandlerCall<TMessage, TWorkflowState>

  /**
   * Gets the `when` handler of `message`, typed by the message, to call it directly in a test
   * @param message The message the workflow handles
   * @returns The handler
   * @throws WorkflowDoesNotHandleMessage if the workflow has no `when` handler for `message`
   * @example
   * const result = await orderWorkflow.whenHandler(CardCharged)(CardCharged({ orderId: '1' }), state, workflowContext())
   */
  whenHandler<TMessage extends Message>(
    message: MessageDeclaration<TMessage>
  ): WorkflowHandlerCall<TMessage, TWorkflowState>
}

/**
 * Any handler passed to `startedBy` or `when`. They're typed by message on the way in, and called with the message
 * they're registered for.
 */
type AnyWorkflowHandler<TWorkflowState extends WorkflowState> =
  WorkflowHandlerFunction<Message, TWorkflowState>

const toHandler = <TWorkflowState extends WorkflowState, TMapping>(
  messageType: MessageDeclaration<Message>,
  customLookup: TMapping | undefined,
  handler: AnyWorkflowHandler<TWorkflowState>
): FunctionWorkflowHandler<TWorkflowState, TMapping> => ({
  messageType,
  customLookup,
  handle: async (message, workflowState, context) =>
    handler(message, workflowState, context)
})

const findHandler = <TWorkflowState extends WorkflowState>(
  name: string,
  handlers: ReadonlyArray<FunctionWorkflowHandler<TWorkflowState, unknown>>,
  message: MessageDeclaration<Message>,
  handlerKind: 'startedBy' | 'when'
): FunctionWorkflowHandler<TWorkflowState, unknown> => {
  const handler = handlers.find(h => h.messageType === message)
  if (!handler) {
    throw new WorkflowDoesNotHandleMessage(name, message, handlerKind)
  }
  return handler
}

const createFunctionWorkflow = <TWorkflowState extends WorkflowState>(
  name: string,
  workflowStateType: WorkflowStateConstructor<TWorkflowState>,
  startedByHandlers: ReadonlyArray<
    FunctionWorkflowHandler<TWorkflowState, WorkflowStartMapping>
  >,
  whenHandlers: ReadonlyArray<FunctionWorkflowHandler<TWorkflowState>>
): FunctionWorkflowDefinition<TWorkflowState, any> =>
  Object.freeze({
    name,
    workflowStateType,
    startedByHandlers: Object.freeze([...startedByHandlers]),
    whenHandlers: Object.freeze([...whenHandlers]),
    startedBy: (
      message: MessageDeclaration<Message>,
      ...args:
        | [AnyWorkflowHandler<TWorkflowState>]
        | [WorkflowStartMapping, AnyWorkflowHandler<TWorkflowState>]
    ) => {
      if (startedByHandlers.some(h => h.messageType === message)) {
        throw new WorkflowAlreadyStartedByMessage(name, message)
      }
      const [mapping, handler] = args.length === 1 ? [undefined, ...args] : args
      if (args.length > 1 && !mapping) {
        // Without this, it would start an instance for each message
        throw new WorkflowKeyMisconfigured(
          name,
          `startedBy(${getMessageName(message)}) was given a mapping that's ${String(mapping)}`
        )
      }
      if (typeof handler !== 'function') {
        throw new WorkflowKeyMisconfigured(
          name,
          `startedBy(${getMessageName(message)}) was given no handler function`
        )
      }
      return createFunctionWorkflow(
        name,
        workflowStateType,
        [...startedByHandlers, toHandler(message, mapping, handler)],
        whenHandlers
      )
    },
    when: (
      message: MessageDeclaration<Message>,
      mappingOrHandler:
        | MessageWorkflowMapping<Message, TWorkflowState>
        | AnyWorkflowHandler<TWorkflowState>,
      handler?: AnyWorkflowHandler<TWorkflowState>
    ) => {
      if (whenHandlers.some(h => h.messageType === message)) {
        throw new WorkflowAlreadyHandlesMessage(name, message)
      }
      const whenHandler =
        typeof mappingOrHandler === 'function'
          ? toHandler<TWorkflowState, MessageWorkflowMapping>(
              message,
              undefined,
              mappingOrHandler
            )
          : toHandler(
              message,
              mappingOrHandler as MessageWorkflowMapping,
              handler!
            )
      return createFunctionWorkflow(
        name,
        workflowStateType,
        startedByHandlers,
        [...whenHandlers, whenHandler]
      )
    },
    startedByHandler: (message: MessageDeclaration<Message>) =>
      findHandler(name, startedByHandlers, message, 'startedBy').handle,
    whenHandler: (message: MessageDeclaration<Message>) =>
      findHandler(name, whenHandlers, message, 'when').handle
  })

/**
 * Declares a workflow with plain functions, as an alternative to a class that extends `Workflow`. Its handlers get
 * the message, the workflow state and a `WorkflowContext` to send, publish, read the message attributes and end the
 * workflow, so they need no container and can be unit tested by calling them directly.
 *
 * Register it with `Bus.configure().withWorkflow(workflow)`. It's handled, persisted and retried the same way as a
 * class workflow. The workflow state class is in the message types that `bus generate-message-types` generates, so
 * its Dates, Maps, Sets and classes are restored.
 * @param workflowStateType The class of the workflow's state. It extends `WorkflowState`, has a unique `$name` and
 * is constructed with no arguments. Its `$name` is the name of the workflow.
 * @returns A workflow with no handlers. Add them with `startedBy` and `when`.
 * @throws WorkflowStateNameNotField if the state's `$name` isn't a field, such as a getter
 * @see https://node-ts.github.io/bus/guide/workflows
 * @example
 * export const orderWorkflow = defineWorkflow(OrderState)
 *   .startedBy(OrderPlaced, async (message, _state, ctx) => {
 *     await ctx.send(ChargeCard({ orderId: message.orderId }))
 *     return { orderId: message.orderId }
 *   })
 *   .when(CardCharged, { lookup: m => m.orderId, mapsTo: 'orderId' }, (_message, _state, ctx) =>
 *     ctx.complete({ charged: true })
 *   )
 *
 * Bus.configure().withWorkflow(orderWorkflow)
 */
export const defineWorkflow = <TWorkflowState extends WorkflowState>(
  workflowStateType: WorkflowStateConstructor<TWorkflowState>
): FunctionWorkflow<TWorkflowState, NoMessages> =>
  createFunctionWorkflow(
    getWorkflowStateName(workflowStateType),
    workflowStateType,
    [],
    []
  )
