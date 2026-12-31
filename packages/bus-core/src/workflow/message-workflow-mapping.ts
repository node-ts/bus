import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { WorkflowState } from './workflow-state'

/**
 * What a `lookup` can return to find workflow state by. The bus compares a Date and a bigint as they're stored in the
 * state: the Date's ISO string and the bigint's digits.
 */
export type WorkflowLookupValue = string | number | bigint | boolean | Date

/**
 * A mapping definition between an incoming message and 0..* workflow state instances in persistence
 * @example
 * { lookup: message => message.orderId, mapsTo: 'orderId' }
 */
export interface MessageWorkflowMapping<
  MessageType extends Message = Message,
  WorkflowStateType extends WorkflowState = WorkflowState
> {
  /**
   * A lookup function that resolves a value used to lookup workflow state. It returns a value of the same type as the
   * field it's matched against: the number `5` doesn't match the string `'5'`.
   *
   * A message for which it returns `undefined` or an empty string belongs to no workflow instance, and is ignored. So
   * is one for which it returns something that isn't a `WorkflowLookupValue`, since a message can hold a value of
   * another type than it's declared with.
   */
  lookup: (
    message: MessageType,
    attributes: MessageAttributes<any, any>
  ) => WorkflowLookupValue | undefined

  /**
   * The field in workflow state where the lookup value is matched against
   */
  mapsTo: keyof WorkflowStateType & string

  /**
   * What to do with a message when no instance has the value yet, such as one that arrives before the message that
   * starts the workflow:
   * - `ignore`: it's deleted, and a warning is logged.
   * - `retry`: it fails with `WorkflowInstanceNotFound`, so it's retried until an instance is started, or dead-lettered
   *   if none is. By default that's after about 41 minutes. The message's other handlers fail with it: they run again
   *   each time, and what they save and send isn't kept until an instance is found.
   *
   * A message whose instance has completed is ignored either way. Once a completed instance is deleted from the
   * database, though, its late messages are retried and dead-lettered.
   * @default 'ignore'
   */
  ifNotFound?: 'ignore' | 'retry'
}

/**
 * How a message starts a workflow that has one instance for each value of a field, its key, or finds the instance
 * that has the value already. The database keeps the key unique, however many copies of a message arrive at once.
 * @example
 * { lookup: message => message.orderId, mapsTo: 'orderId', ifRunning: 'ignore' }
 */
export interface WorkflowStartMapping<
  MessageType extends Message = Message,
  WorkflowStateType extends WorkflowState = WorkflowState
> {
  /**
   * Resolves the key from the message: a value of the same type as the `mapsTo` field, which a new instance's state is
   * given. The number `5` and the string `'5'` are different keys, and so are `'a'` and `'A'`.
   *
   * A message without a key that can be stored is dead-lettered at once with `WorkflowKeyInvalid`. That's one for which
   * this returns `undefined`, an empty string, something that isn't a `WorkflowLookupValue`, or text that's longer than
   * 512 characters or has a character that some databases can't store.
   */
  lookup: (
    message: MessageType,
    attributes: MessageAttributes<any, any>
  ) => WorkflowLookupValue

  /**
   * The field of the workflow state that holds the key. All messages that start the workflow map to the same one, and
   * no handler can change it.
   */
  mapsTo: Exclude<keyof WorkflowStateType & string, `$${string}`>

  /**
   * What to do with the message when the key's instance is already running:
   * - `ignore`: no handler runs and the message is deleted, so the handler only ever starts an instance. Use it when
   *   only the first message counts, such as when copies of it can arrive.
   * - `continue`: the handler is called with the state of the instance. Use it when messages that start the workflow can
   *   arrive in any order. `$version` is 0 only when the instance is new.
   *
   * All messages that start the workflow need the same choice.
   *
   * Copies that arrive together may each run the handler, even with `ignore`. Only one's state and messages are kept,
   * but anything else the handler did has then happened more than once.
   */
  ifRunning: 'ignore' | 'continue'

  /**
   * What to do with the message when the key's instance has completed:
   * - `ignore`: no handler runs and the message is deleted, so a late copy can't start the same work again.
   * - `startNew`: starts another instance, which takes over the key, such as when a customer has one running instance
   *   at a time.
   * @default 'ignore'
   */
  ifCompleted?: 'ignore' | 'startNew'
}

/**
 * The state that a `startedBy` handler with `ifRunning: 'continue'` gets. Its instance may be new, or have been started
 * by another message, so any field but the key and those the bus sets may be missing.
 * @typeParam TWorkflowState The workflow's state
 * @typeParam TKey The field that holds the key, which the mapping `mapsTo`
 * @example
 * pay(message: PaymentReceived, state: StartingWorkflowState<OrderState, 'orderId'>) {
 *   return state.address ? this.completeWorkflow({ paid: true }) : { paid: true }
 * }
 */
export type StartingWorkflowState<
  TWorkflowState extends WorkflowState,
  TKey extends keyof TWorkflowState
> = Readonly<
  Pick<
    TWorkflowState,
    TKey | '$workflowId' | '$version' | '$status' | '$name'
  > &
    Partial<TWorkflowState>
>

/**
 * The state that a `startedBy` handler with a mapping gets. With `ignore` it's always a new instance's, so it has the
 * type that a `startedBy` handler without a mapping gets. If the mapping's type doesn't say which field has the key, none
 * is taken to be set.
 */
export type KeyedStartState<
  TWorkflowState extends WorkflowState,
  TMapping
> = TMapping extends { ifRunning: 'ignore' }
  ? Readonly<TWorkflowState>
  : TMapping extends { mapsTo: infer TKey }
    ? TKey extends keyof TWorkflowState
      ? StartingWorkflowState<TWorkflowState, TKey>
      : never
    : never

/**
 * Whether a mapping's type says that a running instance may be continued. Before the compiler knows the type of a mapping
 * whose `lookup` has a parameter without a type, it checks the other arguments with `WorkflowStartMapping` in its place,
 * whose `ifRunning` is either. An error then is final, so only `continue` by itself counts.
 */
export type ContinuesRunning<TMapping> = TMapping extends {
  ifRunning: infer TChoice
}
  ? [TChoice] extends ['continue']
    ? true
    : false
  : false

/**
 * Checks that a `startedBy` handler takes the state that its mapping gives it. It's `unknown` when it does, and otherwise
 * a type that says what to declare, which no handler has, so the compiler reports it. A mapping whose `ifRunning` is only
 * known when it runs isn't checked.
 */
export type CheckedStartingState<
  THandler,
  TWorkflowState extends WorkflowState,
  TMapping
> =
  ContinuesRunning<TMapping> extends false
    ? unknown
    : THandler extends (
          message: any,
          workflowState: KeyedStartState<TWorkflowState, TMapping>,
          ...rest: any[]
        ) => unknown
      ? unknown
      : {
          "With ifRunning: 'continue' the instance may be new, so type the state parameter as StartingWorkflowState<State, Key>": never
        }

/**
 * Refuses options that a `startedBy` mapping doesn't have, such as a misspelt one, which the compiler allows in an
 * inferred type
 */
export type CheckedStartOptions<TMapping> =
  Exclude<keyof TMapping, keyof WorkflowStartMapping> extends never
    ? unknown
    : {
        'Options that do not exist': Exclude<
          keyof TMapping,
          keyof WorkflowStartMapping
        >
      }

/**
 * The keys of a `when` mapping that start with "if" but aren't its options
 */
type UnknownIfOptions<TMapping> = Exclude<
  Extract<keyof TMapping, `${'i' | 'I'}${'f' | 'F'}${string}`>,
  keyof MessageWorkflowMapping
>

/**
 * Refuses a misspelt `ifNotFound` in a `when` mapping, which would otherwise be ignored. Other names that don't exist are
 * allowed, since they compiled before the mapping had options.
 */
export type CheckedWhenOptions<TMapping> =
  UnknownIfOptions<TMapping> extends never
    ? unknown
    : { 'Options that do not exist': UnknownIfOptions<TMapping> }

/**
 * What a `lookup` returns for a field of the type `TField`: a value of that type, or `never` when values of the type
 * can't be looked up, such as arrays and objects. A field typed `any` or `unknown` takes any `WorkflowLookupValue`.
 */
type LookupValueOfField<TField> = unknown extends TField
  ? WorkflowLookupValue
  : TField extends string
    ? string
    : TField extends number
      ? number
      : TField extends bigint
        ? bigint
        : TField extends boolean
          ? boolean
          : TField extends Date
            ? Date
            : never

/**
 * Checks the `lookup` of a mapping returns a value of the type of the field it `mapsTo`, since any other value would
 * compile and then never match. It's `unknown` when it does, and otherwise the type `lookup` should have, which the
 * mapping doesn't match, so the compiler reports it.
 *
 * A mapping declared with a `MessageWorkflowMapping` annotation isn't checked, as the annotation hides what its `lookup`
 * returns.
 */
export type CheckedWorkflowMapping<
  TMapping,
  TWorkflowState extends WorkflowState
> = TMapping extends {
  lookup: (...args: never[]) => infer TValue
  mapsTo: infer TField extends keyof TWorkflowState
}
  ? [WorkflowLookupValue] extends [TValue]
    ? unknown
    : [TValue] extends [LookupValueOfField<TWorkflowState[TField]> | undefined]
      ? unknown
      : {
          lookup: (
            ...args: never[]
          ) => LookupValueOfField<TWorkflowState[TField]> | undefined
        }
  : unknown
