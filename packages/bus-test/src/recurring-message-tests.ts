import { BusInstance, Persistence, Schedule, sleep } from '@node-ts/bus-core'
import { runUntilKilled } from './run-until-killed'
import {
  CrashPoint,
  createFrequentSchedule,
  createScheduledBus,
  SentOccurrence
} from './scheduled-service'

const SECOND = 1_000

/**
 * How far apart the times are while a process is killed, so that the others are done with one before the next
 */
const CRASH_EVERY_MS = 2 * SECOND

/**
 * How far apart they are when an instance is held back, so that both have started before the first and are done before the next
 */
const HELD_BACK_EVERY_MS = 6 * SECOND

/**
 * How long a message is left to the process that committed it, and how long another may take to notice that it's over
 */
const LEASE_MS = 30 * SECOND
const LEASE_MARGIN_MS = 5 * SECOND

const sortedTimes = (sent: SentOccurrence[]): number[] =>
  sent.map(({ scheduledFor }) => scheduledFor).sort((a, b) => a - b)

/**
 * The times between two others that an interval has
 */
const timesBetween = (from: number, to: number, every: number): number[] => {
  const first = Math.floor(from / every) + 1
  const last = Math.floor(to / every)
  return Array.from({ length: last - first + 1 }, (_, n) => (first + n) * every)
}

/**
 * Waits until just after a time that's a multiple of an interval, and leaves time to do something before the next
 */
const untilAfterNext = async (every: number): Promise<void> =>
  sleep(every - (Date.now() % every) + every / 2)

/**
 * A suite that checks a persistence can keep track of schedules, as `withSchedule()` needs: that each time is sent for once
 * however many instances run, what's sent after downtime or a change, and with a script, what happens when a process is
 * killed. It runs several buses with in-memory queues, and schedules that are due every second.
 * @param createPersistence creates a persistence that uses a store of its own for each name it's given, which is empty the
 * first time. It's called for each instance, so give each its own connections. One that's in memory has to be the same.
 * @param script the path of a script that calls `runScheduledService` with such a persistence, for the store in the `STORE`
 * environment variable. Without it, nothing is killed.
 * @param env other environment variables the script needs
 * @param heldForMs how long the database holds on to the transaction of a killed process. No other sends until then, and the
 * times that are due meanwhile are skipped.
 */
export const recurringMessageTests = (
  createPersistence: (store: string) => Persistence,
  script?: string,
  env: NodeJS.ProcessEnv = {},
  heldForMs = 0
): void => {
  const buses: BusInstance[] = []

  const createBus = (
    store: string,
    schedule: Schedule,
    sent: SentOccurrence[],
    persistence = createPersistence(store),
    onSent: () => void = () => undefined
  ): BusInstance => {
    const bus = createScheduledBus(persistence, schedule, s => {
      sent.push(s)
      onSent()
    })
    buses.push(bus)
    return bus
  }

  const start = async (...started: BusInstance[]) => {
    await started[0].provision()
    await Promise.all(started.map(async bus => bus.initialize()))
    await Promise.all(started.map(async bus => bus.start()))
  }

  const disposeAll = async () => {
    await Promise.all(buses.splice(0).map(async bus => bus.dispose()))
  }

  describe('when messages are sent on a schedule', () => {
    jest.setTimeout(90_000)

    afterAll(disposeAll)

    describe('by several instances that start at once', () => {
      const sent: SentOccurrence[] = []
      let startedAt: number
      let expected: number[]

      beforeAll(async () => {
        await untilAfterNext(SECOND)
        startedAt = Date.now()
        await start(
          ...Array.from({ length: 5 }, () =>
            createBus('at-once', createFrequentSchedule(SECOND), sent)
          )
        )
        await sleep(5 * SECOND)
        await untilAfterNext(SECOND)
        expected = timesBetween(startedAt, Date.now(), SECOND)
        await disposeAll()
      })

      it('should send each time once, and none from before', () => {
        // Those due while they were still starting are nobody's
        const times = sortedTimes(sent)
        expect(times.length).toBeGreaterThanOrEqual(5)
        expect(times).toEqual(expected.slice(-times.length))
      })

      it('should give each message an id of its own', () => {
        expect(new Set(sent.map(({ messageId }) => messageId)).size).toEqual(
          sent.length
        )
      })
    })

    describe('by an instance that only begins once another has sent, in a store that has the row twice', () => {
      const store = 'held-back'
      const sent: SentOccurrence[] = []

      beforeAll(async () => {
        const bothHaveRead = Promise.withResolvers<void>()
        const isSent = Promise.withResolvers<void>()
        let numBegun = 0
        const holdBack = (persistence: Persistence) => {
          const begin = persistence.beginTransaction!.bind(persistence)
          persistence.beginTransaction = async options => {
            if (++numBegun === 1) {
              await bothHaveRead.promise
              return begin(options)
            }
            bothHaveRead.resolve()
            await isSent.promise
            // Until the stored message is deleted, or its id would stop the second
            await sleep(SECOND / 2)
            const transaction = await begin(options)
            // It saves a row of its own, as on MongoDB, which can have two of a schedule. So only the inbox can tell it.
            transaction.saveWorkflowState = async () => undefined
            return transaction
          }
        }
        const persistences = [
          createPersistence(store),
          createPersistence(store)
        ]
        new Set(persistences).forEach(holdBack)
        await untilAfterNext(HELD_BACK_EVERY_MS)
        await start(
          ...persistences.map(persistence =>
            createBus(
              store,
              createFrequentSchedule(HELD_BACK_EVERY_MS),
              sent,
              persistence,
              isSent.resolve
            )
          )
        )
        await isSent.promise
        await sleep(SECOND)
        await disposeAll()
      })

      it('should send the time once', () => {
        expect(sent).toHaveLength(1)
      })
    })

    describe('and no instance runs for a while', () => {
      const sent: SentOccurrence[] = []
      let missed: number[]

      beforeAll(async () => {
        const schedule = createFrequentSchedule(SECOND)
        await start(createBus('downtime', schedule, sent))
        await untilAfterNext(SECOND)
        await disposeAll()
        const stoppedAt = Date.now()
        await sleep(3 * SECOND)
        await untilAfterNext(SECOND)
        missed = timesBetween(stoppedAt, Date.now(), SECOND)
        sent.length = 0
        await start(createBus('downtime', schedule, sent))
        await untilAfterNext(SECOND)
        await disposeAll()
      })

      it('should only send the latest time that was missed', () => {
        expect(missed.length).toBeGreaterThanOrEqual(3)
        const [first, ...later] = sortedTimes(sent)
        expect(first).toBeGreaterThanOrEqual(missed.at(-1)!)
        expect(later).toEqual(
          later.map((_, index) => first + (index + 1) * SECOND)
        )
      })
    })

    describe('and it is due at other times after a restart', () => {
      const sent: SentOccurrence[] = []
      let restartedAt: number

      beforeAll(async () => {
        await start(createBus('changed', createFrequentSchedule(SECOND), sent))
        await untilAfterNext(SECOND)
        await disposeAll()
        await sleep(3 * SECOND)
        await untilAfterNext(2 * SECOND)
        sent.length = 0
        restartedAt = Date.now()
        await start(
          createBus('changed', createFrequentSchedule(2 * SECOND), sent)
        )
        await untilAfterNext(2 * SECOND)
        await disposeAll()
      })

      it('should not send the times it would have had before', () => {
        const times = sortedTimes(sent)
        expect(times.length).toBeGreaterThanOrEqual(1)
        expect(times[0]).toBeGreaterThan(restartedAt)
      })
    })

    describe('and versions with other times run side by side', () => {
      const sent: SentOccurrence[] = []
      let times: number[]
      let expected: number[]

      beforeAll(async () => {
        const intervals = [2 * SECOND, 3 * SECOND]
        await start(
          ...intervals.flatMap(every => [
            createBus('versions', createFrequentSchedule(every), sent),
            createBus('versions', createFrequentSchedule(every), sent)
          ])
        )
        await untilAfterNext(SECOND)
        const from = Date.now()
        await sleep(9 * SECOND)
        await untilAfterNext(SECOND)
        const to = Date.now()
        // One that's due just before then can be sent after it, as one just before the start can
        await untilAfterNext(SECOND)
        await disposeAll()
        times = sortedTimes(sent).filter(time => time > from && time <= to)
        expected = [
          ...new Set(intervals.flatMap(every => timesBetween(from, to, every)))
        ].sort((a, b) => a - b)
      })

      it('should send the times of both, and those they share once', () => {
        expect(times).toEqual(expected)
      })
    })

    if (script) {
      describe.each<[string, CrashPoint]>([
        ['in the transaction', 'in-transaction'],
        ['once it is committed', 'after-commit'],
        ['once the broker has it', 'after-send']
      ])('and the process that sends one is killed %s', (_, crashPoint) => {
        const byOthers: SentOccurrence[] = []
        const byKilled: SentOccurrence[] = []
        const isInTransaction = crashPoint === 'in-transaction'
        let exit: number | NodeJS.Signals
        let expected: number[]

        beforeAll(async () => {
          const schedule = createFrequentSchedule(CRASH_EVERY_MS)
          await start(
            createBus(crashPoint, schedule, byOthers),
            createBus(crashPoint, schedule, byOthers)
          )
          await untilAfterNext(CRASH_EVERY_MS)
          const from = Date.now()
          byOthers.length = 0
          exit = await runUntilKilled(
            script,
            {
              ...env,
              STORE: crashPoint,
              CRASH_POINT: crashPoint,
              EVERY_MS: String(CRASH_EVERY_MS)
            },
            (_child, message) => byKilled.push(message as SentOccurrence)
          )
          const killedAt = Date.now()
          await sleep(isInTransaction ? heldForMs : LEASE_MS)
          const freedAt = Date.now()
          await sleep(LEASE_MARGIN_MS)
          await untilAfterNext(CRASH_EVERY_MS)
          expected = timesBetween(from, Date.now(), CRASH_EVERY_MS).filter(
            time =>
              !isInTransaction ||
              !heldForMs ||
              time < killedAt - CRASH_EVERY_MS ||
              time > freedAt
          )
          await disposeAll()
        })

        it('should be killed as it sends its second message', () => {
          expect(exit).toEqual('SIGKILL')
          expect(byKilled).toHaveLength(crashPoint === 'after-send' ? 2 : 1)
        })

        it('should still send every time', () => {
          const times = new Set(sortedTimes([...byKilled, ...byOthers]))
          expect([...times]).toEqual(expect.arrayContaining(expected))
          if (!isInTransaction || !heldForMs) {
            expect(times.size).toEqual(expected.length)
          }
        })

        it('should only send one twice that the broker had already, with the same id', () => {
          const all = [...byKilled, ...byOthers]
          const twice = byOthers.filter(({ scheduledFor }) =>
            byKilled.some(killed => killed.scheduledFor === scheduledFor)
          )
          expect(twice).toEqual(
            crashPoint === 'after-send' ? [byKilled[1]] : []
          )
          expect(new Set(all.map(({ messageId }) => messageId)).size).toEqual(
            new Set(sortedTimes(all)).size
          )
        })
      })
    }
  })
}
