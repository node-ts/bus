import {
  ClassConstructor,
  UnrestoredWorkflow,
  Workflow
} from '@node-ts/bus-core'
import { BUS_WORKFLOW_METADATA } from './bus-discovery-metadata'
import { BusRegistrationOptions } from './bus-registration-options'
import { NeedsGeneratedTypes } from './needs-generated-types'

/**
 * Registers a class workflow that's a Nest provider with a bus, which resolves it from Nest's container for each
 * message it handles. Only classes that extend `Workflow` can be decorated. The class must still be in a module's
 * `providers`. Workflows declared with `defineWorkflow()` are registered with `BusModule.forFeature()` instead.
 *
 * A state or message with a field that JSON can't restore, such as a `Date`, doesn't compile unless `generatedTypes` is
 * set.
 * @param options which bus to register it with, and whether that bus is given generated message types
 * @example
 * ```ts
 * @BusWorkflow()
 * @Injectable()
 * export class ShippingWorkflow extends Workflow<ShippingState> {
 *   ...
 * }
 * ```
 */
export function BusWorkflow(
  options?: BusRegistrationOptions & { generatedTypes?: false | undefined }
): <TWorkflow extends ClassConstructor<Workflow<any>>>(
  target: TWorkflow & NeedsGeneratedTypes<UnrestoredWorkflow<TWorkflow>>
) => void
export function BusWorkflow(
  options: BusRegistrationOptions & { generatedTypes: true }
): <TWorkflow extends ClassConstructor<Workflow<any>>>(
  target: TWorkflow
) => void
export function BusWorkflow(options?: BusRegistrationOptions) {
  return (target: ClassConstructor<Workflow<any>>): void => {
    BUS_WORKFLOW_METADATA(options)(target)
  }
}
