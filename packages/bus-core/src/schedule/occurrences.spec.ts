import { cronOccurrences, intervalOccurrences } from './occurrences'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

const toList = (field: string, min: number, max: number): number[] =>
  field.split(',').flatMap(item => {
    const [range, step] = item.split('/')
    const [from, to = from] =
      range === '*' ? [min, max] : range.split('-').map(Number)
    return Array.from({ length: to - from + 1 }, (_, n) => from + n).filter(
      value => (value - from) % Number(step ?? 1) === 0
    )
  })

/**
 * Gets what the clock on the wall shows at every minute from two days before a time until two days after another
 */
const readWallClock = (
  timeZone: string,
  from: number,
  to: number
): Map<number, number> => {
  const format = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    dateStyle: 'short',
    timeStyle: 'medium'
  })
  return new Map(
    Array.from({ length: (to - from + 4 * DAY) / MINUTE }, (_, n) => {
      const instant = from - 2 * DAY + n * MINUTE
      return [
        instant,
        Date.parse(`${format.format(instant).replace(' ', 'T')}Z`)
      ]
    })
  )
}

/**
 * Finds the times by looking at the wall clock at every minute, with the rule as the docs word it. Only expressions for
 * every date, with numbers.
 */
const lookAtEveryMinute = (
  cron: string,
  walls: Map<number, number>,
  from: number,
  to: number
): number[] => {
  const [minuteField, hourField] = cron.split(' ')
  const minutes = toList(minuteField, 0, 59)
  const hours = toList(hourField, 0, 23)
  const matches = (wall: number) =>
    minutes.includes(new Date(wall).getUTCMinutes()) &&
    hours.includes(new Date(wall).getUTCHours())

  const found = new Set<number>()
  const seen = new Set<number>()
  let previous = NaN
  for (const [instant, wall] of walls) {
    if (hours.length === 24) {
      if (matches(wall)) {
        found.add(instant)
      }
    } else {
      for (let skipped = previous + MINUTE; skipped < wall; skipped += MINUTE) {
        if (matches(skipped)) {
          found.add(instant + skipped - previous - MINUTE)
        }
      }
      if (matches(wall) && !seen.has(wall)) {
        found.add(instant)
      }
      seen.add(wall)
    }
    previous = wall
  }
  return [...found]
    .filter(instant => instant > from && instant <= to)
    .sort((a, b) => a - b)
}

const forwards = (
  { next }: ReturnType<typeof cronOccurrences>,
  from: number,
  to: number
) => {
  const all: number[] = []
  for (let at = next(from); at <= to; at = next(at)) {
    all.push(at)
  }
  return all
}

const backwards = (
  { latest }: ReturnType<typeof cronOccurrences>,
  from: number,
  to: number
) => {
  const all: number[] = []
  for (let at = latest(to); at > from; at = latest(at - 1)) {
    all.unshift(at)
  }
  return all
}

const toText = (instants: number[]) =>
  instants.map(instant => new Date(instant).toISOString())

const list = (cron: string, timeZone: string, after: string, count: number) => {
  const { next } = cronOccurrences(cron, timeZone)
  let at = Date.parse(after)
  return Array.from({ length: count }, () =>
    new Date((at = next(at))).toISOString().replace(':00.000Z', 'Z')
  )
}

describe('cronOccurrences', () => {
  describe('when clocks change', () => {
    const crons = [
      '0 2 * * *',
      '30 1,2 * * *',
      '0 0 * * *',
      '45 23 * * *',
      '10,50 0,23 * * *',
      '0,30 0-3 * * *',
      '*/20 */2 * * *',
      '*/15 * * * *',
      '0 * * * *'
    ]
    it.each([
      ['by an hour, forwards', 'Europe/Berlin', '2026-03-27', '2026-04-01'],
      ['by an hour, back', 'Europe/Berlin', '2026-10-23', '2026-10-28'],
      ['by 30 minutes', 'Australia/Lord_Howe', '2026-10-02', '2026-10-07'],
      [
        'by 30 minutes, back',
        'Australia/Lord_Howe',
        '2026-04-03',
        '2026-04-08'
      ],
      ['at midnight', 'Africa/Cairo', '2026-04-22', '2026-04-27'],
      ['back to the day before', 'Africa/Cairo', '2026-10-28', '2026-11-02'],
      ['at 23:30, by 30 minutes', 'Asia/Pyongyang', '2018-05-02', '2018-05-08'],
      ['back at 00:01', 'America/St_Johns', '2006-10-27', '2006-11-01'],
      ['forwards at 00:01', 'America/St_Johns', '2007-03-09', '2007-03-14'],
      ['by a whole day', 'Pacific/Apia', '2011-12-28', '2012-01-02']
    ])(
      'should be due as the wall clock says, %s in %s',
      (_, timeZone, from, to) => {
        const range = [Date.parse(from), Date.parse(to)] as const
        const walls = readWallClock(timeZone, ...range)
        for (const cron of crons) {
          const expected = toText(lookAtEveryMinute(cron, walls, ...range))
          const sut = cronOccurrences(cron, timeZone)
          expect({ cron, times: toText(forwards(sut, ...range)) }).toEqual({
            cron,
            times: expected
          })
          expect({ cron, times: toText(backwards(sut, ...range)) }).toEqual({
            cron,
            times: expected
          })
        }
      }
    )

    it('should send a time that is skipped as much later as the clocks moved', () => {
      expect(
        list('30 2 * * *', 'Europe/Berlin', '2026-03-28T12:00Z', 2)
      ).toEqual(['2026-03-29T01:30Z', '2026-03-30T00:30Z'])
    })

    it('should send a time that comes twice once', () => {
      expect(
        list('30 2 * * *', 'Europe/Berlin', '2026-10-24T12:00Z', 2)
      ).toEqual(['2026-10-25T00:30Z', '2026-10-26T01:30Z'])
    })
  })

  describe('when only some dates match', () => {
    it.each([
      ['weekdays', '0 9 * * MON-fri', '2026-05-29', '2026-05-29 2026-06-01'],
      [
        'a month by name',
        '0 9 1 jan,JUL *',
        '2026-01-02',
        '2026-07-01 2027-01-01'
      ],
      ['Sunday as 7', '0 9 * * 7', '2026-06-01', '2026-06-07 2026-06-14'],
      [
        'either of two day fields',
        '0 9 13 * 5',
        '2026-06-06',
        '2026-06-12 2026-06-13'
      ],
      [
        'odd days that are Mondays',
        '0 9 */2 * 1',
        '2026-06-02',
        '2026-06-15 2026-06-29'
      ],
      ['29 February', '0 9 29 2 *', '2096-03-01', '2104-02-29 2108-02-29'],
      [
        'a Sunday in a leap year',
        '0 9 29 2 */7',
        '2076-03-01',
        '2088-02-29 2128-02-29'
      ],
      [
        'a step in a range',
        '0 9 1-10/4 6 *',
        '2026-06-02',
        '2026-06-05 2026-06-09'
      ]
    ])('should be due on %s', (_, cron, after, dates) => {
      expect(list(cron, 'UTC', `${after}T00:00Z`, 2)).toEqual(
        dates.split(' ').map(date => `${date}T09:00Z`)
      )
    })
  })

  it('should allow more than one space between fields', () => {
    expect(list(' 5  4 * * * ', 'UTC', '2026-06-01T00:00Z', 1)).toEqual([
      '2026-06-01T04:05Z'
    ])
  })
})

describe('intervalOccurrences', () => {
  it('should count from 1970, so that every process agrees', () => {
    const { next, latest } = intervalOccurrences(15 * MINUTE)
    const at = Date.parse('2026-06-01T10:07:31Z')
    expect(toText([latest(at), next(at)])).toEqual([
      '2026-06-01T10:00:00.000Z',
      '2026-06-01T10:15:00.000Z'
    ])
    expect(latest(next(at))).toEqual(next(at))
  })
})
