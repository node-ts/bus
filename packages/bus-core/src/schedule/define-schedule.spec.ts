import { defineCommand } from '@node-ts/bus-messages'
import { defineSchedule } from './define-schedule'
import { InvalidOccurrencesOptions, InvalidSchedule } from './error'
import { occurrencesOf } from './occurrences-of'

const Report = defineCommand('@node-ts/bus-core/schedule-spec-report')<{
  asOf: string
}>()
const send = ({ scheduledFor }: { scheduledFor: Date }) =>
  Report({ asOf: scheduledFor.toISOString() })
const timeZone = 'UTC'
// As a setting, which only the runtime checks
const defineFrom = (cron: string) =>
  defineSchedule('nightly', { cron, timeZone, send })

describe('defineSchedule', () => {
  it.each([
    ['0 2 * *', 'it has 4 fields'],
    ['0 0 2 * * *', 'it has 6 fields'],
    ['', 'it has 0 fields'],
    ['@daily', 'it has 1 field,'],
    ['60 * * * *', '"60" can\'t be its minute, which is from 0 to 59'],
    ['* 24 * * *', '"24" can\'t be its hour'],
    ['0 0 0 * *', '"0" can\'t be its day of the month'],
    ['0 0 L * *', '"L" can\'t be its day of the month'],
    [
      '0 0 1 13 *',
      '"13" can\'t be its month, which is from 1 to 12 or JAN to DEC'
    ],
    ['0 0 * * MONDAY', '"MONDAY" can\'t be its day of the week'],
    ['0 0 * * 8', '"8" can\'t be its day of the week'],
    ['0 0 * * 1,', '"" can\'t be its day of the week'],
    ['5/10 * * * *', 'a step, which needs * or a range'],
    ['*/0 * * * *', "a step that isn't a number from 1 to 99"],
    ['*/5/5 * * * *', "a step that isn't a number from 1 to 99"],
    ['1-2-3 * * * *', '"1-2-3" isn\'t a range'],
    ['9-5 * * * *', '"9-5" of its minute ends before it begins'],
    ['0 0 * * SAT-SUN', 'Sunday is 7 at the end of a range, as in 6-7'],
    ['0 0 31 2 *', 'no month it names has such a day'],
    ['0 0 30,31 2 */2', 'no month it names has such a day']
  ])('should refuse the cron expression %p', (cron, reason) => {
    expect(() => defineFrom(cron)).toThrow(InvalidSchedule)
    expect(() => defineFrom(cron)).toThrow(reason)
  })

  it.each<[string, string, object, string]>([
    ['an id', '', { cron: '0 2 * * *', timeZone, send }, 'its id'],
    ['an id that is text', 'a\0', { every: 60_000, send }, 'its id'],
    ['a time zone', 'a', { cron: '0 2 * * *', send }, 'needs a timeZone'],
    [
      'a time zone that exists',
      'a',
      { cron: '0 2 * * *', timeZone: 'Australia/Sidney', send },
      "no time zone 'Australia/Sidney'"
    ],
    ['times', 'a', { send }, 'either cron or every'],
    [
      'only one kind of times',
      'a',
      { cron: '0 2 * * *', timeZone, every: 60_000, send },
      'either cron or every'
    ],
    [
      'an id that fits in an index',
      'a'.repeat(201),
      { every: 60_000, send },
      'its id has 201 characters'
    ],
    [
      'times that are dates',
      'a',
      { every: Number.MAX_SAFE_INTEGER, send },
      "Schedule 'a' isn't valid: every is 9007199254740991"
    ],
    ['a minute or more', 'a', { every: 59_999, send }, 'every is 59999'],
    ['a whole number', 'a', { every: NaN, send }, 'every is NaN'],
    ['a function', 'a', { every: 60_000 }, 'either send or publish'],
    [
      'only one function',
      'a',
      { every: 60_000, send, publish: send },
      'either send or publish'
    ]
  ])('should need %s', (_, id, options, reason) => {
    const define = () =>
      defineSchedule(id, options as { every: number; send: typeof send })
    expect(define).toThrow(InvalidSchedule)
    expect(define).toThrow(reason)
  })

  it('should not repeat a long id', () => {
    const define = () =>
      defineSchedule('a'.repeat(200_000), { every: 60_000, send })
    expect(define).toThrow(/^.{1,400}$/)
  })

  it('should create the message for a time without sending it', () => {
    const scheduledFor = new Date('2026-10-01T16:00:00Z')
    expect(defineFrom('0 2 * * *').createMessage({ scheduledFor })).toEqual(
      Report({ asOf: '2026-10-01T16:00:00.000Z' })
    )
  })
})

describe('occurrencesOf', () => {
  const nightly = defineSchedule('nightly', {
    cron: '0 2 * * *',
    timeZone: 'Australia/Sydney',
    send
  })

  it('should list the times after a date, across a clock change', () => {
    expect(
      occurrencesOf(nightly, { after: new Date('2026-10-02'), count: 3 })
    ).toEqual([
      new Date('2026-10-02T16:00Z'),
      new Date('2026-10-03T16:00Z'),
      new Date('2026-10-04T15:00Z')
    ])
  })

  it.each([
    [new Date('soon'), 1],
    [new Date(0), 1.5],
    [new Date(0), -1]
  ])('should refuse to list after %p as many as %p', (after, count) => {
    expect(() => occurrencesOf(nightly, { after, count })).toThrow(
      InvalidOccurrencesOptions
    )
  })
})
