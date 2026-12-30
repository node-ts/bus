import {
  cronOccurrences,
  intervalOccurrences,
  Occurrences
} from './occurrences'
import { Schedule } from './schedule'

/**
 * Gets the times of a schedule
 * @throws Error if its cron expression isn't valid, and RangeError if there's no such time zone
 */
export const occurrencesFor = ({
  cron,
  timeZone,
  every
}: Pick<Schedule, 'cron' | 'timeZone' | 'every'>): Occurrences =>
  every === undefined
    ? cronOccurrences(cron!, timeZone!)
    : intervalOccurrences(every)
