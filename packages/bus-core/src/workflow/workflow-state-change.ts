import { FieldPath } from '../serialization/unrestored-fields'
import { WorkflowState } from './workflow-state'

/**
 * The changes a workflow handler returns to be merged into the workflow state and saved. It may be a copy of the
 * whole state, such as `{ ...state, orderId }`: `$workflowId`, `$version` and `$name` are managed by the bus, so
 * any values returned for them are ignored.
 * @example
 * const change: WorkflowStateChange<OrderState> = { orderId: '1' }
 */
export type WorkflowStateChange<TWorkflowState extends WorkflowState> =
  Partial<TWorkflowState>

/**
 * What a workflow handler returns: changes to the workflow state to save, or nothing to leave it unchanged
 */
export type WorkflowHandlerResult<TWorkflowState extends WorkflowState> =
  void | WorkflowStateChange<TWorkflowState>

/**
 * Values whose fields aren't compared with the workflow state
 */
type OpaqueValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | Date
  | Map<unknown, unknown>
  | Set<unknown>
  | ((...args: never[]) => unknown)

/** The objects in a union, without its arrays and opaque values */
type ObjectsIn<T> = T extends OpaqueValue | readonly unknown[] ? never : T

/** The keys of every type in a union, where `keyof` only has those they share */
type KeyOf<T> = T extends unknown ? keyof T : never

type FieldOf<T, TKey> = T extends unknown
  ? TKey extends keyof T
    ? T[TKey]
    : never
  : never

type ElementOf<T> = T extends readonly (infer TElement)[] ? TElement : never

/** Whether any object in a union has no known fields, such as `object` or `Record<string, unknown>` */
type TakesAnyField<T> = T extends unknown
  ? [keyof T] extends [never]
    ? true
    : string extends keyof T
      ? true
      : false
  : never

/**
 * A value to compare with its type in the state, and the path to it, or `never` when there's nothing to compare. A
 * union of values becomes a union of comparisons, each with the whole of `TTarget`.
 */
type Comparison<TValue, TTarget, TPath extends string> = 0 extends 1 & TValue
  ? never
  : unknown extends TTarget
    ? never
    : TValue extends OpaqueValue
      ? never
      : TValue extends readonly unknown[]
        ? [TValue, Extract<TTarget, readonly unknown[]>, TPath]
        : [ObjectsIn<TTarget>] extends [never]
          ? never
          : true extends TakesAnyField<ObjectsIn<TTarget>>
            ? never
            : [TValue, ObjectsIn<TTarget>, TPath]

/** The paths of the fields directly in the values of `TLevel` that aren't in their targets */
type UnknownFields<TLevel> = TLevel extends [
  infer TValue,
  infer TTarget,
  infer TPath extends string
]
  ? TValue extends readonly unknown[]
    ? never
    : {
        [TKey in keyof TValue & string]: TKey extends KeyOf<TTarget>
          ? never
          : FieldPath<TPath, TKey>
      }[keyof TValue & string]
  : never

/** The comparisons of what's directly inside those in `TLevel` */
type NextLevel<TLevel> = TLevel extends [
  infer TValue,
  infer TTarget,
  infer TPath extends string
]
  ? TValue extends readonly (infer TElement)[]
    ? Comparison<TElement, ElementOf<TTarget>, `${TPath}[]`>
    : {
        [TKey in keyof TValue & string]: Comparison<
          TValue[TKey],
          FieldOf<TTarget, TKey>,
          FieldPath<TPath, TKey>
        >
      }[keyof TValue & string]
  : never

/**
 * The comparisons that could find something: a value of the same type as its target has no unknown fields
 */
type Unsettled<TLevel> = TLevel extends [infer TValue, infer TTarget, string]
  ? // Written out, not as a type of its own, which would be compared by assignability rather than identity
    (<G>() => G extends TValue ? 1 : 2) extends <G>() => G extends TTarget
      ? 1
      : 2
    ? never
    : TLevel
  : never

/** The comparisons without their paths, so that a union holds each once */
type WithoutPaths<TLevel> = TLevel extends [infer TValue, infer TTarget, string]
  ? [TValue, TTarget, '']
  : never

/**
 * Whether there's an unknown field in `TLevel`, or up to 20 levels inside it. It goes level by level, where a union
 * holds each comparison once, so types that link to each other are compared once per level however many paths lead to
 * them. The limit ends the search in types that refer to themselves.
 */
type HasUnknownField<TLevel, TDepth extends unknown[] = []> = [TLevel] extends [
  never
]
  ? false
  : TDepth['length'] extends 20
    ? false
    : [UnknownFields<TLevel>] extends [never]
      ? HasUnknownField<
          WithoutPaths<Unsettled<NextLevel<TLevel>>>,
          [...TDepth, 0]
        >
      : true

/** The unknown fields at the first level that has any. It only ends if `HasUnknownField` found one. */
type NearestUnknownFields<TLevel> = [UnknownFields<TLevel>] extends [never]
  ? NearestUnknownFields<Unsettled<NextLevel<TLevel>>>
  : UnknownFields<TLevel>

/** The nearest unknown fields in each comparison of `TLevel` */
type NearestInEach<TLevel> = TLevel extends unknown
  ? HasUnknownField<TLevel> extends true
    ? NearestUnknownFields<TLevel>
    : never
  : never

/**
 * The paths of fields in `TValue` that aren't in `TTarget`, such as `'total'` or `'customer.nickname'`. For each field
 * of `TValue`, it's only those nearest to it. It's `never` when every field is in `TTarget`. Each type in a union
 * `TValue` is checked, and may have the fields of any type in a union `TTarget`.
 *
 * Nothing is checked when `TValue` is `any`, or when `TTarget` has no known fields, such as `unknown`, `object` or
 * `Record<string, unknown>`: any field fits it. Fields more than 20 levels inside `TValue` aren't either.
 * @example
 * type Extra = UnknownWorkflowStateFields<{ orderId: string; total: number }, OrderState> // 'total'
 */
type UnknownWorkflowStateFields<TValue, TTarget> =
  // Not only a shortcut: errors would show a union written here by this type's name, without the paths
  HasUnknownField<Comparison<TValue, TTarget, ''>> extends true
    ? | UnknownFields<Comparison<TValue, TTarget, ''>>
      | NearestInEach<NextLevel<Comparison<TValue, TTarget, ''>>>
    : never

/**
 * Checks what a workflow handler `THandler` returns has no fields, at any depth, that aren't in the workflow state.
 * TypeScript doesn't flag extra fields in an object returned from a callback, so a misspelt field would otherwise
 * compile and be saved. It's `unknown` when the handler is valid, and otherwise a type naming the unknown fields,
 * which the handler doesn't match, so the compiler reports them.
 *
 * Only what the handler's type says it returns can be checked. A handler annotated with a return type, or declared
 * with a `WorkflowHandlerFunction` type annotation, is checked against that type rather than the object it returns.
 */
export type CheckedWorkflowHandler<
  THandler,
  TWorkflowState extends WorkflowState
> = THandler extends (...args: never[]) => infer TReturn
  ? [UnknownWorkflowStateFields<Awaited<TReturn>, TWorkflowState>] extends [
      never
    ]
    ? unknown
    : {
        'Fields that are not in the workflow state': UnknownWorkflowStateFields<
          Awaited<TReturn>,
          TWorkflowState
        >
      }
  : unknown
