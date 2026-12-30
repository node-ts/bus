/**
 * One of the five fields of a cron expression
 */
interface CronField {
  name: string
  min: number
  max: number
  /**
   * Names for its values, the first of which is `min`
   */
  names: string[]
}

const MINUTE: CronField = { name: 'minute', min: 0, max: 59, names: [] }
const HOUR: CronField = { name: 'hour', min: 0, max: 23, names: [] }
const DAY_OF_MONTH: CronField = {
  name: 'day of the month',
  min: 1,
  max: 31,
  names: []
}
const MONTH: CronField = {
  name: 'month',
  min: 1,
  max: 12,
  names: 'JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC'.split(' ')
}
// 7 is Sunday too
const DAY_OF_WEEK: CronField = {
  name: 'day of the week',
  min: 0,
  max: 7,
  names: 'SUN MON TUE WED THU FRI SAT'.split(' ')
}

const HOURS_IN_DAY = 24
const LONGEST_MONTHS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]

/**
 * The times on a wall clock that a cron expression matches
 */
export interface ParsedCron {
  /**
   * In order, as are the hours
   */
  minutes: number[]
  hours: number[]
  /**
   * Whether it matches every hour, so that it follows real time when clocks change
   */
  isEveryHour: boolean
  /**
   * @param date midnight in UTC of the date on the wall clock
   */
  matchesDate(date: Date): boolean
}

/**
 * Reads a cron expression of five fields: minute, hour, day of the month, month and day of the week. Each is `*`, a value, a
 * range or a list of them, and `*` and ranges can have a step. Months and weekdays have names of three letters. If neither
 * day field starts with `*`, a date has to match only one of them, as `crontab(5)` describes.
 * @throws Error that says what's wrong with it, to put in the text of another
 */
export const parseCron = (cron: string): ParsedCron => {
  const fields = cron.trim().split(/\s+/)
  if (fields.length !== 5) {
    const numFields = cron.trim() ? fields.length : 0
    throw new Error(
      `it has ${numFields} ${numFields === 1 ? 'field' : 'fields'}, and needs 5: minute, hour, day of the month, month and day of the week`
    )
  }
  const minutes = parseField(fields[0], MINUTE)
  const hours = parseField(fields[1], HOUR)
  const days = parseField(fields[2], DAY_OF_MONTH)
  const months = parseField(fields[3], MONTH)
  const weekdays = new Set(
    [...parseField(fields[4], DAY_OF_WEEK)].map(weekday => weekday % 7)
  )
  const isAnyDay = fields[2].startsWith('*')
  const isAnyWeekday = fields[4].startsWith('*')
  const needsBoth = isAnyDay || isAnyWeekday
  if (
    needsBoth &&
    ![...months].some(month =>
      [...days].some(day => day <= LONGEST_MONTHS[month - 1])
    )
  ) {
    throw new Error('no month it names has such a day')
  }
  const inOrder = (values: Set<number>) => [...values].sort((a, b) => a - b)
  return {
    minutes: inOrder(minutes),
    hours: inOrder(hours),
    isEveryHour: hours.size === HOURS_IN_DAY,
    matchesDate: date => {
      if (!months.has(date.getUTCMonth() + 1)) {
        return false
      }
      const matchesDay = days.has(date.getUTCDate())
      const matchesWeekday = weekdays.has(date.getUTCDay())
      return needsBoth
        ? matchesDay && matchesWeekday
        : matchesDay || matchesWeekday
    }
  }
}

const parseField = (text: string, field: CronField): Set<number> => {
  const values = new Set<number>()
  for (const item of text.split(',')) {
    const [range, step, ...rest] = item.split('/')
    if (rest.length > 0 || (step !== undefined && !/^[1-9]\d?$/.test(step))) {
      throw new Error(
        `"${item}" in its ${field.name} has a step that isn't a number from 1 to 99`
      )
    }
    const { from, to } = parseRange(range, field, step !== undefined)
    for (let value = from; value <= to; value += Number(step ?? 1)) {
      values.add(value)
    }
  }
  return values
}

const parseRange = (
  range: string,
  field: CronField,
  hasStep: boolean
): { from: number; to: number } => {
  if (range === '*') {
    return {
      from: field.min,
      // Or a step would count Sunday twice
      to: field === DAY_OF_WEEK ? 6 : field.max
    }
  }
  const bounds = range.split('-')
  if (bounds.length > 2) {
    throw new Error(`"${range}" isn't a range of its ${field.name}`)
  }
  const from = parseValue(bounds[0], field)
  if (bounds.length === 1) {
    if (hasStep) {
      throw new Error(
        `"${range}" in its ${field.name} has a step, which needs * or a range`
      )
    }
    return { from, to: from }
  }
  const to = parseValue(bounds[1], field)
  if (to < from) {
    throw new Error(
      `the range "${range}" of its ${field.name} ends before it begins${field === DAY_OF_WEEK && to === 0 ? '. Sunday is 7 at the end of a range, as in 6-7' : ''}`
    )
  }
  return { from, to }
}

const parseValue = (text: string, field: CronField): number => {
  const named = field.names.indexOf(text.toUpperCase())
  if (named >= 0) {
    return field.min + named
  }
  const value = /^\d{1,2}$/.test(text) ? Number(text) : NaN
  if (!(value >= field.min && value <= field.max)) {
    throw new Error(
      `"${text}" can't be its ${field.name}, which is from ${field.min} to ${field.max}${field.names.length > 0 ? ` or ${field.names[0]} to ${field.names.at(-1)}` : ''}`
    )
  }
  return value
}
