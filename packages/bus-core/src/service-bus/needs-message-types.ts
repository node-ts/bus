import {
  HasMethod,
  IsAny,
  Message,
  MessageAttributes,
  MessageDeclaration,
  UnrestoredByJson,
  UnrestoredFields
} from '@node-ts/bus-messages'
import { HandlerContext } from '../handler'
import { ClassConstructor } from '../util'
import {
  FunctionWorkflow,
  NoMessages,
  Workflow,
  WorkflowState
} from '../workflow'

type UnknownType = "its type isn't known here (keep the exact type)"

/**
 * What's reported in place of fields when the compiler can't tell which message or workflow state a registration is
 * for, such as a bare function, or a handler whose type was widened
 */
export type UnknownRegistration =
  UnknownType | `${string}(message) is typed any`

/**
 * `unknown` when there are no unrestored fields, and otherwise a type naming them and the fix, which nothing matches,
 * so the compiler reports it
 */
export type NeedsMessageTypes<TFields> = [TFields] extends [never]
  ? unknown
  : [TFields] extends [UnknownRegistration]
    ? {
        "Can't tell which message this handles. Declare a function handler with handlerFor(Message, handler), and don't widen the type of a handler or workflow": TFields
      }
    : {
        "JSON can't restore these fields. Call withMessageTypes() with generated message types first, or use JSON types such as an ISO string": TFields
      }

/** Whether a type says nothing about its fields: `any`, or the base type of every message or workflow state */
type IsUnknownType<T, TBase> =
  IsAny<T> extends true
    ? true
    : true extends (
          T extends unknown
            ? // Written out, not as a type of its own, which would be compared by assignability rather than identity
              (<G>() => G extends TBase ? 1 : 2) extends <G>() => G extends T
                ? 1
                : 2
              ? true
              : false
            : never
        )
      ? true
      : false

/** What JSON can't restore in a message, or `never` */
export type UnrestoredMessage<TMessage> = [TMessage] extends [never]
  ? UnknownType
  : unknown extends TMessage
    ? UnknownType
    : IsUnknownType<TMessage, Message> extends true
      ? UnknownType
      : UnrestoredFields<TMessage>

/**
 * The same for a message from another system, which gets no prototype, and may be typed `any` or `unknown`. A custom
 * handler doesn't say which declaration it's for, so the bus can't apply a schema for it.
 */
export type UnrestoredCustomMessage<TMessage> =
  IsAny<TMessage> extends true
    ? never
    : unknown extends TMessage
      ? never
      : HasMethod<TMessage> extends true
        ? 'the message (class instance)'
        : UnrestoredByJson<TMessage>

/**
 * The message a function handler is called with. The indexed access stops the compiler inferring TMessage from it, which
 * `NoInfer` would need TypeScript 5.4 for. A handler of any `Message` is inferred as `unknown`.
 */
type HandledMessage<TMessage> = unknown extends TMessage
  ? any
  : [TMessage][TMessage extends any ? 0 : never]

type FunctionRegistration<TMessage> = {
  messageType: MessageDeclaration<TMessage & Message> | MessageDeclaration<any>
  messageHandler:
    | ((
        message: HandledMessage<TMessage>,
        attributes: MessageAttributes<any, any>,
        context: HandlerContext
      ) => unknown)
    | ClassConstructor<{ handle: TMessage | AnyHandle }>
}

type ClassRegistration<THandled> = ClassConstructor<{
  messageType: MessageDeclaration<THandled & Message> | MessageDeclaration<any>
  handle: THandled | AnyHandle
}>
type AnyHandle = (message: any, attributes: any, context: any) => unknown

/**
 * A handler `withHandler()` registers: what `handlerFor()` returns, or a class that implements `Handler`. `THandled` is
 * inferred as the message, and for a class also as its `handle` method, so both can be checked.
 */
export type HandlerRegistration<THandled> =
  | FunctionRegistration<THandled>
  // Each message on its own, for an array of handlers of different messages
  | (THandled extends unknown ? FunctionRegistration<THandled> : never)
  | ClassRegistration<THandled>

/**
 * What JSON can't restore in what a registration handles, or `never`. A class handler's `handle` may take more than its
 * `messageType` says, such as `Envelope<Order>` for `Envelope`, so it's looked at too.
 */
export type UnrestoredHandled<THandled> = [
  UnrestoredMessage<Exclude<THandled, AnyHandle>>
] extends [never]
  ? UnrestoredHandle<Extract<THandled, AnyHandle>>
  : UnrestoredMessage<Exclude<THandled, AnyHandle>>

/** A workflow `withWorkflow()` registers */
export type WorkflowRegistration =
  ClassConstructor<Workflow<WorkflowState>> | FunctionWorkflow<WorkflowState>

type HandlerMethod<TWorkflow> = Exclude<
  {
    [K in keyof TWorkflow]: TWorkflow[K] extends (...args: never[]) => unknown
      ? K
      : never
  }[keyof TWorkflow],
  keyof Workflow<WorkflowState>
> &
  string

/** The fields of what a class workflow's method takes first, if it can be a message */
type UnrestoredArgument<TMethod, TName extends string> = TMethod extends (
  message: infer TArgument,
  ...rest: never[]
) => unknown
  ? IsAny<TArgument> extends true
    ? `${TName}(message) is typed any`
    : unknown extends TArgument
      ? never
      : TArgument extends object
        ? '$name' extends keyof TArgument
          ? UnrestoredFields<TArgument, `${TName}(message)`>
          : HasMethod<TArgument> extends true
            ? never
            : UnrestoredFields<TArgument, `${TName}(message)`>
        : never
  : never

type UnrestoredState<TState> =
  IsUnknownType<TState, WorkflowState> extends true
    ? UnknownType
    : UnrestoredFields<TState, 'state'>

/** What JSON can't restore in a workflow's state and messages, or `never` */
export type UnrestoredWorkflow<TWorkflow> =
  TWorkflow extends FunctionWorkflow<infer TState, infer TMessage>
    ? | UnrestoredState<TState>
      | ([TMessage] extends [NoMessages]
          ? UnknownType
          : UnrestoredMessage<TMessage>)
    : TWorkflow extends abstract new (...args: any[]) => infer TInstance
      ? TInstance extends Workflow<infer TState>
        ? | UnrestoredState<TState>
          | ([HandlerMethod<TInstance>] extends [never]
              ? UnknownType
              : {
                  [K in HandlerMethod<TInstance>]: K extends keyof TInstance
                    ? UnrestoredArgument<TInstance[K], K>
                    : never
                }[HandlerMethod<TInstance>])
        : UnknownType
      : UnknownType

type UnrestoredHandle<THandle> =
  Parameters<Extract<THandle, AnyHandle>> extends [infer TMessage, ...unknown[]]
    ? IsAny<TMessage> extends true
      ? never
      : UnrestoredArgument<THandle, 'handle'>
    : never
