import { Milliseconds } from '../util'
import { WideEvent } from './wide-event'

/**
 * Called with each wide event. What it returns isn't waited for, and it can't affect the message.
 */
export type WideEventReporter = (event: WideEvent) => unknown

/**
 * Options for `Bus.configure().withWideEvents()`
 */
export interface WideEventsOptions {
  /**
   * The share of successes to report, from 0 to 1, picked at random. Successes are the outcomes `handled` and `duplicate`.
   * Any other outcome is always reported.
   * @default 1
   */
  sampleSuccesses?: number | undefined

  /**
   * Always report a success that took longer than this, in milliseconds, from being received until it was settled
   * @default no limit, so slow successes are sampled like the rest
   */
  slowerThanMs?: Milliseconds | undefined
}
