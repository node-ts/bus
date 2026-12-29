import {
  ClassConstructor,
  FunctionWorkflow,
  Handler,
  HandlerDefinition,
  HandlerFor,
  HandlerRegistration,
  UnrestoredHandled,
  UnrestoredWorkflow,
  Workflow,
  WorkflowRegistration
} from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { NeedsGeneratedTypes } from './needs-generated-types'

/**
 * A handler to register with `BusModule.forFeature()`: a class that implements `Handler`, or a handler declared
 * with `handlerFor()`
 */
export type BusFeatureHandler =
  | ClassConstructor<Handler<any, any>>
  | HandlerFor<Message, HandlerDefinition<any, any>>

/**
 * A workflow to register with `BusModule.forFeature()`: a class that extends `Workflow`, or a workflow declared
 * with `defineWorkflow()`
 */
export type BusFeatureWorkflow =
  ClassConstructor<Workflow<any>> | FunctionWorkflow<any>

/**
 * The handlers and workflows a feature module registers with a bus
 */
export interface BusFeature {
  /**
   * Class handlers, which must also be providers, and handlers declared with `handlerFor()`
   */
  handlers?: readonly BusFeatureHandler[] | undefined
  /**
   * Class workflows, which must also be providers, and workflows declared with `defineWorkflow()`
   */
  workflows?: readonly BusFeatureWorkflow[] | undefined
}

/**
 * A `BusFeature` whose handlers and workflows the compiler checks, so one with a field that JSON can't restore, such as
 * a `Date`, is reported. `TMessages` and `TWorkflows` are inferred from them.
 */
export interface CheckedBusFeature<
  TMessages extends readonly unknown[],
  TWorkflows extends readonly WorkflowRegistration[]
> {
  /**
   * Class handlers, which must also be providers, and handlers declared with `handlerFor()`
   */
  handlers?:
    | {
        [K in keyof TMessages]: HandlerRegistration<TMessages[K]> &
          NeedsGeneratedTypes<UnrestoredHandled<TMessages[K]>>
      }
    | undefined
  /**
   * Class workflows, which must also be providers, and workflows declared with `defineWorkflow()`
   */
  workflows?:
    | {
        [K in keyof TWorkflows]: TWorkflows[K] &
          NeedsGeneratedTypes<UnrestoredWorkflow<TWorkflows[K]>>
      }
    | undefined
}
