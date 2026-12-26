import { Scope } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { ClassConstructor } from '@node-ts/bus-core'
import { BusClassNotProvided } from './error'

/**
 * Gets the scope a class is provided in, in any module of the application, without creating it. It's `REQUEST` for
 * a provider that depends on a request-scoped one too.
 * @throws BusClassNotProvided if the class isn't a provider, with Nest's error as its cause
 */
export const providerScope = (
  moduleRef: ModuleRef,
  type: ClassConstructor<unknown>
): Scope | undefined => {
  try {
    return moduleRef.introspect(type).scope
  } catch (error) {
    throw new BusClassNotProvided(type.name, error)
  }
}
