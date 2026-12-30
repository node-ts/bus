import { InMemoryQueueConfiguration } from './in-memory-queue-configuration'

/**
 * The `endpointName` of an `InMemoryQueue` that isn't given one
 */
export const DEFAULT_IN_MEMORY_ENDPOINT_NAME = 'in-memory'

/**
 * The settings of an `InMemoryQueue` that isn't given any
 */
export class DefaultInMemoryQueueConfiguration implements InMemoryQueueConfiguration {
  receiveTimeoutMs = 1000

  endpointName = DEFAULT_IN_MEMORY_ENDPOINT_NAME
}
