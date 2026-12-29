import {
  InjectionToken,
  ModuleMetadata,
  OptionalFactoryDependency
} from '@nestjs/common'
import { BusFeature } from './bus-feature'

/**
 * Options for `BusModule.forFeature()`
 */
export type BusFeatureOptions = BusFeatureRegistrationOptions & BusFeature

/**
 * Which bus `BusModule.forFeature()` and `forFeatureAsync()` register with
 */
export interface BusFeatureRegistrationOptions {
  /**
   * The name of the bus to register the handlers and workflows with, as given to `BusModule.forRoot({ name })`
   * @default 'default'
   */
  bus?: string | undefined
  /**
   * Set when the bus is given generated message types (`withMessageTypes()`) for these handlers and workflows, so fields that JSON can't restore,
   * such as Dates, are allowed. The bus then fails to start without message types for everything it handles.
   * @default false
   */
  generatedTypes?: boolean | undefined
}

/**
 * Options for `BusModule.forFeatureAsync()`, which declares handlers and workflows with providers injected from
 * Nest's container
 */
export interface BusFeatureAsyncOptions<
  TDependencies extends unknown[] = unknown[],
  TFeature = BusFeature
>
  extends BusFeatureRegistrationOptions, Pick<ModuleMetadata, 'imports'> {
  /**
   * The providers to pass to `useFactory`, in order, from the modules in `imports`. They must be singletons, since
   * the factory runs once.
   */
  inject?: (InjectionToken | OptionalFactoryDependency)[] | undefined
  /**
   * Declares the handlers and workflows, usually with `handlerFor()` and `defineWorkflow()` closing over the
   * injected providers
   * @example
   * inject: [PaymentGateway],
   * useFactory: (gateway: PaymentGateway) => ({ handlers: [chargeCreditCardHandler(gateway)] })
   */
  useFactory: (...dependencies: TDependencies) => TFeature | Promise<TFeature>
}
