/**
 * What other services are told, such as an event of `@node-ts/bus-messages`
 */
export interface IntegrationEvent {
  /**
   * The name it's delivered by
   */
  readonly $name: string

  /**
   * The version of its contract
   */
  readonly $version: number
}
