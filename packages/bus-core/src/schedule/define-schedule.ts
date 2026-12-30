import { Command, Event } from '@node-ts/bus-messages'
import { Milliseconds } from '../util'
import { summarizeError } from '../util/error-text'
import { inspect } from '../util/node-builtins'
import { CronExpression } from './cron-expression'
import { InvalidSchedule } from './error'
import { occurrencesFor } from './occurrences'
import { Occurrence, Schedule } from './schedule'

/**
 * The least time between two occurrences of an interval, as of a cron expression. Each is kept in the inbox for days.
 */
const MIN_INTERVAL_MS: Milliseconds = 60_000

/**
 * The most, which is far below where times can no longer be dates
 */
const MAX_INTERVAL_MS: Milliseconds = 366 * 24 * 60 * 60_000

/**
 * The longest id, in characters. A database can't look up a much longer one, since its indexes limit what they hold.
 */
const MAX_ID_LENGTH = 200

/**
 * When a schedule sends its message: at the times of a cron expression, or at an interval
 */
export type ScheduleTimes<TCron extends string = string> =
  | {
      /**
       * Five fields: minute, hour, day of the month, month and day of the week, such as `0 2 * * *` for 02:00 each day
       */
      cron: CronExpression<TCron>
      /**
       * The time zone of the cron expression, such as `Europe/Berlin` or `UTC`
       */
      timeZone: string
      every?: never
    }
  | {
      /**
       * How far apart the times are, in milliseconds, from a minute (60,000) to 366 days. They count from 1970 in UTC, so that every instance has
       * the same ones: `15 * 60_000` is at 0, 15, 30 and 45 minutes past the hour.
       */
      every: Milliseconds
      cron?: never
      timeZone?: never
    }

type IsUnion<T, TAll = T> = T extends unknown
  ? [TAll] extends [T]
    ? false
    : true
  : never

/**
 * `unknown` for messages of one type, and otherwise a type that says what's wrong, which no function matches
 */
type OneMessageType<TMessage extends Command | Event> =
  true extends IsUnion<TMessage['$name']>
    ? {
        'A schedule has one type of message. Define a schedule for each': never
      }
    : unknown

/**
 * What a schedule sends
 */
export type ScheduleMessage<TMessage extends Command | Event> =
  | {
      /**
       * Creates the command to send for a time. It isn't async: read what the work needs in the handler. It's also called when
       * the bus is provisioned and initialized, to learn which message it is, so it mustn't have side effects or need
       * anything that's only there later.
       *
       * The compiler can't tell whether it returns one type of message if that's a type parameter, as in a generic function
       * of your own, and refuses it. Type such a function as `() => Command` instead.
       */
      send: ((occurrence: Occurrence) => TMessage) & OneMessageType<TMessage>
      publish?: never
    }
  | {
      /**
       * Creates the event to publish for a time, as `send` does for a command
       */
      publish: ((occurrence: Occurrence) => TMessage) & OneMessageType<TMessage>
      send?: never
    }

/**
 * Declares a message that's sent again and again, such as every night, to give to `withSchedule()`. The compiler checks a
 * cron expression that's written out.
 * @param id its name, of 200 characters at most. Renaming it makes it another schedule.
 * @param options when it's due, and a function that creates its message
 * @returns the schedule
 * @throws InvalidSchedule if the id is empty or too long, the cron expression or time zone isn't valid, or `every` is less than
 * a minute or more than 366 days
 * @example
 * export const nightlyReport = defineSchedule('nightly-report', {
 *   cron: '0 2 * * *',
 *   timeZone: 'Australia/Sydney',
 *   send: ({ scheduledFor }) => GenerateReport({ asOf: scheduledFor.toISOString() })
 * })
 * @example
 * export const cleanup = defineSchedule('cleanup', { every: 15 * 60_000, publish: () => CleanupDue() })
 */
export const defineSchedule = <
  TMessage extends Command | Event,
  TCron extends string = string
>(
  id: string,
  options: ScheduleTimes<TCron> & ScheduleMessage<TMessage>
): Schedule<TMessage> => {
  const { cron, timeZone, every, send, publish } = options
  // Also for JavaScript, and for what the compiler can't tell
  const fail = (reason: string): never => {
    throw new InvalidSchedule(id, reason)
  }
  if (typeof id !== 'string' || !id || /[\p{Cc}\p{Cs}]/u.test(id)) {
    fail('its id has to be a text that can be printed')
  }
  if (id.length > MAX_ID_LENGTH) {
    fail(
      `its id has ${id.length} characters, and can have ${MAX_ID_LENGTH} at most`
    )
  }
  if ((cron === undefined) === (every === undefined)) {
    fail('it needs either cron or every')
  }
  if (
    every !== undefined &&
    !(
      Number.isSafeInteger(every) &&
      every >= MIN_INTERVAL_MS &&
      every <= MAX_INTERVAL_MS
    )
  ) {
    fail(
      `every is ${inspect(every)}, and has to be a whole number of milliseconds from ${MIN_INTERVAL_MS} to ${MAX_INTERVAL_MS}, which is 366 days`
    )
  }
  if (cron !== undefined && (typeof timeZone !== 'string' || !timeZone)) {
    fail("it needs a timeZone, such as 'Europe/Berlin' or 'UTC'")
  }
  const createMessage = send ?? publish
  if (typeof createMessage !== 'function' || (send && publish)) {
    return fail('it needs either send or publish, a function')
  }
  const schedule: Schedule<TMessage> = Object.freeze({
    id,
    kind: send ? 'send' : 'publish',
    ...(every === undefined ? { cron, timeZone } : { every }),
    createMessage: (occurrence: Occurrence) => createMessage(occurrence)
  })
  try {
    occurrencesFor(schedule)
  } catch (error) {
    fail(
      error instanceof RangeError
        ? `there's no time zone ${inspect(timeZone)}`
        : `its cron expression ${inspect(cron)} isn't valid: ${error instanceof Error ? error.message : summarizeError(error)}`
    )
  }
  return schedule
}
