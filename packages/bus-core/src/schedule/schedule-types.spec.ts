import { Command, defineCommand, defineEvent } from '@node-ts/bus-messages'
import { compileExample } from '../test/compile-example'
import { defineSchedule } from './define-schedule'
import { InvalidSchedule } from './error'
import { Occurrence, Schedule } from './schedule'

const Report = defineCommand('@node-ts/bus-core/schedule-types-spec-report')<{
  day: string
}>()
const Digest = defineCommand('@node-ts/bus-core/schedule-types-spec-digest')<{
  day: string
}>()
const Closed = defineEvent('@node-ts/bus-core/schedule-types-spec-closed')<{
  day: string
}>()
class Cleanup extends Command {
  static readonly NAME = '@node-ts/bus-core/schedule-types-spec-cleanup'
  readonly $name = Cleanup.NAME
  readonly $version = 0
}
const send = ({ scheduledFor }: Occurrence) =>
  Report({ day: scheduledFor.toISOString() })
const timeZone = 'Australia/Sydney'
const isWeekly = ({ scheduledFor }: Occurrence) =>
  scheduledFor.getUTCDay() === 1

/* eslint-disable @typescript-eslint/no-unused-expressions -- only their types matter */
const compiles = () => {
  defineSchedule('a', {
    cron: '0 2 * * *',
    timeZone,
    send: ({ scheduledFor }) => Report({ day: scheduledFor.toISOString() })
  }).createMessage({ scheduledFor: new Date() }).day
  defineSchedule('b', {
    cron: '*/15 9-17 1,15 jan-MAR/2 Mon-Fri',
    timeZone,
    publish: ({ scheduledFor }) => Closed({ day: scheduledFor.toISOString() })
  })
  defineSchedule('c', { every: 60_000, send: () => new Cleanup() })

  // Known only when it runs
  const hour: number = 2
  defineSchedule('d', { cron: `0 ${hour} * * *`, timeZone, send })
  defineSchedule('e', { cron: process.env.CRON!, timeZone, send })
  const branded = '0 2 * * *' as string & { readonly brand: 'cron' }
  defineSchedule('f', { cron: branded, timeZone, send })
  const shared = { cron: '0 2 * * *', timeZone, send }
  defineSchedule('g', shared)
  const crons = { nightly: '0 2 * * *', weekly: '0 2 * * 1' } as const
  for (const key of ['nightly', 'weekly'] as const) {
    defineSchedule(key, { cron: crons[key], timeZone, send })
  }
  const all: Schedule[] = [
    defineSchedule('h', { every: 60_000, send }),
    defineSchedule('i', { every: 60_000, send: () => new Cleanup() })
  ]
  const everyMinute = (id: string, create: () => Command) =>
    defineSchedule(id, { every: 60_000, send: create })
  return [...all, everyMinute('j', () => new Cleanup())]
}

const refused = () => {
  // @ts-expect-error 4 fields
  defineSchedule('a', { cron: '0 2 * *', timeZone, send })
  // @ts-expect-error 6 fields
  defineSchedule('b', { cron: '0 0 2 * * *', timeZone, send })
  // @ts-expect-error no such minute
  defineSchedule('c', { cron: '60 2 * * *', timeZone, send })
  // @ts-expect-error no such hour
  defineSchedule('d', { cron: '0 24 * * *', timeZone, send })
  // @ts-expect-error no such day of the month
  defineSchedule('e', { cron: '0 2 32 * *', timeZone, send })
  // @ts-expect-error no such month
  defineSchedule('f', { cron: '0 2 1 JANUARY *', timeZone, send })
  // @ts-expect-error no such day of the week
  defineSchedule('g', { cron: '0 2 * * 1,8', timeZone, send })
  // @ts-expect-error a step without a range
  defineSchedule('h', { cron: '5/10 * * * *', timeZone, send })
  // @ts-expect-error not a cron expression
  defineSchedule('i', { cron: '@daily', timeZone, send })
  // @ts-expect-error no time zone
  defineSchedule('j', { cron: '0 2 * * *', send })
  // @ts-expect-error both kinds of times
  defineSchedule('k', { cron: '0 2 * * *', timeZone, every: 60_000, send })
  // @ts-expect-error neither kind of times
  defineSchedule('l', { send })
  // @ts-expect-error a field of the message is missing
  defineSchedule('m', { every: 60_000, send: () => Report({}) })
  // @ts-expect-error async, though the handler reads the data
  defineSchedule('n', { every: 60_000, send: async () => new Cleanup() })
  // @ts-expect-error nothing to send
  defineSchedule('o', { every: 60_000 })
  // @ts-expect-error not a message
  defineSchedule('p', { every: 60_000, send: () => ({ day: 'x' }) })
  defineSchedule('q', {
    every: 60_000,
    // @ts-expect-error two types of message
    send: o => (isWeekly(o) ? Digest({ day: '' }) : Report({ day: '' }))
  })
  const generic = <T extends Command>(create: () => T) =>
    // @ts-expect-error the compiler can't tell that a type parameter is one type of message
    defineSchedule('r', { every: 60_000, send: create })
  generic(() => new Cleanup())
}

describe('defineSchedule', () => {
  jest.setTimeout(60_000)

  it('should compile, and accept, what works', () => {
    process.env.CRON = '0 2 * * *'
    expect(compiles).not.toThrow()
  })

  it('should not compile, nor accept, what does not', () => {
    expect(refused).toThrow(InvalidSchedule)
  })

  it.each([
    [">>>cron: '60 2 * * *'", `"60" isn't a cron minute`],
    [">>>cron: '0 25 * * *'", `"25" isn't a cron hour`],
    [">>>cron: '0 0 2 * * *'", 'A cron expression has 5 fields']
  ])('should say what is wrong with %s', (times, text) => {
    const errors = compileExample(
      __dirname,
      `import { defineCommand } from '@node-ts/bus-messages'
import { defineSchedule } from '../index'
const Report = defineCommand('report')()
defineSchedule('nightly', { ${times}, timeZone: 'UTC', send: () => Report() })`
    )
    // The compiler escapes the quotes
    const [{ text: message, isAtMarker }] = errors
    expect(isAtMarker).toEqual(true)
    expect(message.replaceAll('\\', '')).toContain(text)
  })
})
