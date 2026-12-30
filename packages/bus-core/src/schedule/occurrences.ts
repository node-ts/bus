import { Milliseconds } from '../util'
import { ParsedCron, parseCron } from './parse-cron'

const MINUTE_MS: Milliseconds = 60_000
const DAY_MS: Milliseconds = 24 * 60 * MINUTE_MS

/**
 * How many dates to look through. The same date in February falls on the same day of the week again after 40 years at most.
 */
const MAX_DATES = 41 * 366

/**
 * When a schedule is due, as milliseconds since 1970
 */
export interface Occurrences {
  /**
   * Gets the first time after another
   */
  next(after: number): number
  /**
   * Gets the last time that isn't after another
   */
  latest(until: number): number
}

/**
 * Counts from 1970 rather than from when the process started, so that every instance has the same times
 */
export const intervalOccurrences = (every: Milliseconds): Occurrences => ({
  next: after => (Math.floor(after / every) + 1) * every,
  latest: until => Math.floor(until / every) * every
})

/**
 * Works out the times of a cron expression in a time zone. When its clocks change, a time that's skipped comes as much later
 * as the clocks moved, and of one that comes twice, the first counts. An expression that matches every hour follows real
 * time instead, so that it neither pauses nor doubles.
 * @throws Error that says what's wrong with the expression, to put in the text of another
 * @throws RangeError if there's no such time zone
 */
export const cronOccurrences = (
  cron: string,
  timeZone: string
): Occurrences => {
  const parsed = parseCron(cron)
  const wallClock = createWallClock(timeZone)

  const search = (
    from: number,
    step: 1 | -1,
    pick: (onDate: number[]) => number | undefined
  ): number => {
    const today = Math.floor(wallClock(from) / DAY_MS) * DAY_MS
    const pickOn = (n: number) =>
      pick(occurrencesOn(today + n * step * DAY_MS, parsed, wallClock))
    // A clock change can move a time to the next date, so start a day early
    for (let n = -1; n < MAX_DATES; n++) {
      const found = pickOn(n)
      if (found !== undefined) {
        // When the clocks change around midnight, times of the next date can come before some of this one
        const beyond = pickOn(n + 1) ?? found
        return step === 1 ? Math.min(found, beyond) : Math.max(found, beyond)
      }
    }
    // Not reached, since parseCron() refuses dates that don't exist
    return NaN
  }
  return {
    next: after =>
      search(after, 1, all => all.find(instant => instant > after)),
    latest: until =>
      search(until, -1, all => all.findLast(instant => instant <= until))
  }
}

/**
 * Tells what the clock on the wall shows at an instant, as if that were a time in UTC
 */
type WallClock = (instant: number) => number

const createWallClock = (timeZone: string): WallClock => {
  const format = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric'
  })
  return instant => {
    const parts = Object.fromEntries(
      format.formatToParts(instant).map(({ type, value }) => [type, value])
    )
    return Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    )
  }
}

/**
 * Gets the instants, in order, of a cron expression's times on a date
 * @param date midnight of the date on the wall clock
 */
const occurrencesOn = (
  date: number,
  parsed: ParsedCron,
  wallClock: WallClock
): number[] => {
  if (!parsed.matchesDate(new Date(date))) {
    return []
  }
  // How far the wall clock is ahead of UTC on either side of the date, wherever that is
  const offsetAt = (instant: number) => wallClock(instant) - instant
  const before = offsetAt(date - DAY_MS)
  const after = offsetAt(date + 2 * DAY_MS)

  const instantsOf = (wall: number): number[] => {
    if (before === after) {
      return [wall - before]
    }
    const instants = [wall - before, wall - after]
      .filter(instant => wallClock(instant) === wall)
      .sort((a, b) => a - b)
    return parsed.isEveryHour ? instants : [instants[0] ?? wall - before]
  }
  const all = parsed.hours.flatMap(hour =>
    parsed.minutes.flatMap(minute =>
      instantsOf(date + (hour * 60 + minute) * MINUTE_MS)
    )
  )
  return [...new Set(all)].sort((a, b) => a - b)
}
