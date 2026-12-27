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
}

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
