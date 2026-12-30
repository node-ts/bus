import { InvalidOccurrencesOptions } from './error'
import { occurrencesFor } from './occurrences-for'
import { Schedule } from './schedule'

/**
 * Which times of a schedule to list
 */
export interface OccurrencesOptions {
  /**
   * The time after which to start
   */
  after: Date
  /**
   * How many to list
   */
  count: number
}

/**
 * Lists the times a schedule is due, such as to check them in a test. It works them out as the bus does.
 * @param schedule what `defineSchedule()` returned
 * @param options from when, and how many
 * @returns the times, in order
 * @throws InvalidOccurrencesOptions if `after` isn't a valid date, or `count` isn't a whole number of 0 or more
 * @example
 * occurrencesOf(nightlyReport, { after: new Date('2026-10-02'), count: 3 })
 */
export const occurrencesOf = (
  schedule: Schedule,
  { after, count }: OccurrencesOptions
): Date[] => {
  let last = after instanceof Date ? after.getTime() : NaN
  if (Number.isNaN(last) || !Number.isSafeInteger(count) || count < 0) {
    throw new InvalidOccurrencesOptions(schedule.id, after, count)
  }
  const occurrences = occurrencesFor(schedule)
  return Array.from({ length: count }, () => {
    last = occurrences.next(last)
    return new Date(last)
  })
}
