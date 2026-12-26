import { ModuleRef } from '@nestjs/core'
import { ClassConstructor } from '@node-ts/bus-core'

/**
 * Whether a class is a provider of any scope in any module of the application, without creating it
 */
export const isProvided = (
  moduleRef: ModuleRef,
  type: ClassConstructor<unknown>
): boolean => {
  try {
    // Throws for a class that isn't a provider
    moduleRef.introspect(type)
    return true
  } catch {
    return false
  }
}
