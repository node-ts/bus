import { SettledMessage } from './settled-message'

/**
 * Everything known about one attempt at handling a message, in one record, which `withWideEvents()` reports
 */
export interface WideEvent extends SettledMessage {
  /**
   * The share of attempts like this one that are reported, above 0 and up to 1. The event stands for `1 / sampleRate`
   * attempts, so add those up to count them. It's 1 unless it's a success and `sampleSuccesses` is lower.
   */
  readonly sampleRate: number
}
