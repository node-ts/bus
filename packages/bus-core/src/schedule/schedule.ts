import { Message } from '@node-ts/bus-messages'
import { Milliseconds } from '../util'

/**
 * One of the times a schedule sends its message for
 */
export interface Occurrence {
  /**
   * When it was due. The message is sent a moment later, or much later if no instance was running, so handlers should use
   * this time rather than the current one.
   */
  readonly scheduledFor: Date
}

/**
 * A message that's sent again and again, declared with `defineSchedule()` and given to `withSchedule()`
 */
export interface Schedule<TMessage extends Message = Message> {
  /**
   * Its name, which identifies it together with the `endpointName` of the bus' transport
   */
  readonly id: string

  /**
   * Whether the message is sent as a command, or published as an event
   */
  readonly kind: 'send' | 'publish'

  /**
   * The cron expression it follows, unless it has an interval
   */
  readonly cron?: string | undefined

  /**
   * The time zone of its cron expression
   */
  readonly timeZone?: string | undefined

  /**
   * How far apart its times are, unless it has a cron expression
   */
  readonly every?: Milliseconds | undefined

  /**
   * Creates the message for a time, with the schedule's function, such as in a test. It sends nothing.
   * @param occurrence the time to create it for
   * @returns the message
   * @example
   * expect(nightlyReport.createMessage({ scheduledFor: new Date('2026-10-01T16:00Z') })).toEqual(
   *   GenerateReport({ asOf: '2026-10-01T16:00:00.000Z' })
   * )
   */
  createMessage(occurrence: Occurrence): TMessage
}
