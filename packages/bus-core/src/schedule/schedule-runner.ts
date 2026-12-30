import { Logger } from '../logger'
import { WorkInProgress } from '../service-bus/work-in-progress'
import { Milliseconds, serializeError } from '../util'
import { isInstanceOf } from '../util/error-text'
import { settleWithin } from '../util/settle-within'
import {
  Persistence,
  WorkflowStateVersionConflict
} from '../workflow/persistence'
import { ScheduleStoreTimedOut } from './error'
import { OccurrenceSender } from './occurrence-sender'
import { Occurrences, occurrencesFor } from './occurrences'
import { Schedule } from './schedule'
import { ScheduleState } from './schedule-state'
import { MAX_AHEAD_MS, ScheduleStore } from './schedule-store'

/**
 * How long the transaction of an occurrence may wait for this process, such as for middleware, before the database ends it.
 * Until then, no other instance can send that schedule's message.
 */
export const SCHEDULE_TRANSACTION_TIMEOUT_MS: Milliseconds = 10_000

/**
 * How long to wait for the database before giving up on a try, whose transaction is then rolled back. It's longer than
 * another instance can hold the schedule for, and than a broker has to take the message.
 */
const CHECK_TIMEOUT_MS: Milliseconds = 15_000

/**
 * The longest to wait for the next occurrence before looking at the clock again, which may have been set, or have stood
 * still while a laptop slept. It's also the longest between two tries.
 */
const MAX_WAIT_MS: Milliseconds = 60_000

/**
 * How many schedules are checked at a time, and the longest random wait before that. Many are often due at the same minute,
 * on every instance. It's also how many connections schedules can hold when the database doesn't answer.
 */
const CHECK_CONCURRENCY = 2
const MAX_JITTER_MS: Milliseconds = 250

/**
 * How long a schedule waits for others before that's logged. It's longer than a try takes that's given up on.
 */
const LONG_WAIT_MS: Milliseconds = 2 * CHECK_TIMEOUT_MS

/**
 * How many schedules are read at a time as the bus starts, before it handles messages
 */
const REGISTER_CONCURRENCY = 5

const FIRST_RETRY_MS: Milliseconds = 1_000
const CONFLICT_RETRY_MS: Milliseconds = 5
const MAX_CONFLICTS = 10

/**
 * A schedule, and what this process knows of it
 */
interface RunningSchedule {
  schedule: Schedule
  occurrences: Occurrences
  /**
   * The last occurrence that needs nothing more from this process. At first, the time from which occurrences count.
   */
  doneUntil: Milliseconds
  /**
   * When this process started it
   */
  startedAt: Milliseconds
  hasLoggedClock: boolean
}

/**
 * Sends the messages of a bus' schedules when they're due. Each instance works out the times itself, and only asks the
 * database once one is due: the latest that's due is sent, if it's later than the last that was. Earlier ones are skipped.
 */
export class ScheduleRunner {
  private readonly running: RunningSchedule[]
  private loops: Promise<void>[] = []
  private readonly slots = new Set<{ readonly heldBy: string }>()
  private readonly waitingForSlot: ((hasSlot: boolean) => void)[] = []

  constructor(
    schedules: readonly Schedule[],
    private readonly persistence: Pick<Persistence, 'durable'>,
    private readonly store: ScheduleStore,
    private readonly sender: OccurrenceSender,
    private readonly workInProgress: WorkInProgress,
    private readonly logger: Logger
  ) {
    this.running = schedules.map(schedule => ({
      schedule,
      occurrences: occurrencesFor(schedule),
      doneUntil: 0,
      startedAt: 0,
      hasLoggedClock: false
    }))
  }

  /**
   * Reads how far the schedules have got, and saves those that are new or due at other times now. The bus does this before it
   * reads a message, so that it doesn't start if it isn't allowed to.
   * @param isStopped whether the bus was told to stop meanwhile, from when no other schedule is read
   * @throws ScheduleStoreTimedOut if the persistence doesn't answer
   * @throws the persistence's error
   */
  async register(isStopped: () => boolean): Promise<void> {
    const waiting = [...this.running]
    const registerWaiting = async () => {
      while (waiting.length && !isStopped()) {
        const running = waiting.shift()!
        try {
          await this.inTime(running, async () => this.registerOne(running))
        } catch (error) {
          waiting.length = 0
          throw error
        }
      }
    }
    const results = await Promise.allSettled(
      Array.from({ length: REGISTER_CONCURRENCY }, registerWaiting)
    )
    const failure = results.find(({ status }) => status === 'rejected')
    if (failure) {
      throw (failure as PromiseRejectedResult).reason
    }
    if (this.persistence.durable === false) {
      this.logger.warn(
        `Schedules are kept in ${this.persistence.constructor.name}, which other processes can't see, so each instance sends every message, and one that's due while the process is stopped isn't sent. Configure a durable persistence with withPersistence(), such as PostgresPersistence from @node-ts/bus-postgres.`
      )
    }
  }

  /**
   * Starts sending
   * @param stopping aborted as soon as the bus is told to stop, from when no other occurrence is started
   */
  start(stopping: AbortSignal): void {
    this.loops = this.running.map(async running => this.run(running, stopping))
  }

  /**
   * Waits for the messages that are being sent. The signal has to be aborted first.
   */
  async stop(): Promise<void> {
    this.waitingForSlot.splice(0).forEach(resolve => resolve(false))
    await Promise.all(this.loops)
  }

  private async registerOne(running: RunningSchedule): Promise<void> {
    const { schedule, occurrences } = running
    running.startedAt = Date.now()
    running.doneUntil = await this.store.register(schedule, running.startedAt)
    this.logger.info('Schedule started', {
      schedule: schedule.id,
      next: toText(occurrences.next(Date.now()))
    })
  }

  /**
   * Checks a schedule whenever it's due. It handles its own errors, so it never rejects.
   */
  private async run(
    running: RunningSchedule,
    stopping: AbortSignal
  ): Promise<void> {
    let numConflicts = 0
    let numFailures = 0
    while (!stopping.aborted) {
      // One look at the clock for both, or a time that comes in between is missed
      const now = Date.now()
      if (!this.isDue(running, now)) {
        await sleepUnlessAborted(
          Math.min(running.occurrences.next(now) - now, MAX_WAIT_MS),
          stopping
        )
        continue
      }
      await sleepUnlessAborted(Math.random() * MAX_JITTER_MS, stopping)
      try {
        const leaveSlot = await this.takeSlot(running, stopping)
        if (!leaveSlot) {
          return
        }
        // It keeps the slot after its time is up, until the database has let go of its connection
        await this.inTime(running, async givenUp =>
          this.check(running, stopping, givenUp, leaveSlot).finally(leaveSlot)
        )
        numConflicts = 0
        numFailures = 0
      } catch (error) {
        const { id } = running.schedule
        const isConflict = isInstanceOf(error, WorkflowStateVersionConflict)
        if (isConflict && ++numConflicts < MAX_CONFLICTS) {
          // Another instance sent another occurrence, or registered another definition
          await sleepUnlessAborted(CONFLICT_RETRY_MS, stopping)
          continue
        }
        const retryInMs = Math.min(
          FIRST_RETRY_MS * 2 ** numFailures++,
          MAX_WAIT_MS,
          // None, if it has come since
          Math.max(running.occurrences.next(now) - Date.now(), 0)
        )
        this.logger.error(
          isConflict
            ? `Failed to save a schedule, since its stored state keeps being changed, is held by an instance that hangs, or can't be updated. Look at the row or document in ${ScheduleState.NAME} whose scheduleId is this one. It's tried again until its next time.`
            : "Failed to send a schedule's message. It's tried again until its next time, but not while two tries of this instance still wait for the database.",
          { schedule: id, retryInMs, error: serializeError(error) }
        )
        await sleepUnlessAborted(retryInMs, stopping)
      }
    }
  }

  /**
   * Gets whether an occurrence is due that this process doesn't know was sent. A time of its own that's ahead of the clock
   * came from a clock that was wrong and has been set since, so it says nothing.
   */
  private isDue(running: RunningSchedule, now: Milliseconds): boolean {
    if (isAhead(running.doneUntil, now) || isAhead(running.startedAt, now)) {
      running.doneUntil = now
      running.startedAt = now
    }
    return running.occurrences.latest(now) > running.doneUntil
  }

  /**
   * Sends the latest occurrence that's due, if it's later than the last one sent
   * @param givenUp aborted once it has taken too long, from when it sends nothing
   * @param leaveSlot called once its transaction has ended. What it may still wait for, the broker or middleware, mustn't hold
   * up the other schedules.
   */
  private async check(
    running: RunningSchedule,
    stopping: AbortSignal,
    givenUp: AbortSignal,
    leaveSlot: () => void
  ): Promise<void> {
    const now = Date.now()
    if (stopping.aborted || !this.isDue(running, now)) {
      return
    }
    const { schedule } = running
    const due = running.occurrences.latest(now)
    const state = await this.store.read(schedule)
    givenUp.throwIfAborted()
    if (!state) {
      // Removed since. The occurrence is still due on the next check, and later than this.
      await this.store.register(schedule, running.doneUntil)
      return
    }
    const last = Date.parse(state.last ?? '')
    const isClockWrong = isAhead(last, now)
    if (isClockWrong) {
      this.logClock(running, state)
    } else {
      running.hasLoggedClock = false
    }
    // When a wrong clock wrote the last one, nothing tells whether those before this start were sent. The inbox knows of the rest.
    if (isClockWrong ? due <= running.startedAt : due <= last) {
      running.doneUntil = due
      return
    }
    if (stopping.aborted) {
      return
    }
    const message = await this.sender.send(
      schedule,
      state,
      due,
      leaveSlot,
      givenUp
    )
    running.doneUntil = due
    if (message) {
      const { isDropped, ...sent } = message
      this.logger.info(
        isDropped
          ? "Outgoing middleware dropped a schedule's message"
          : "Sent a schedule's message",
        { schedule: schedule.id, scheduledFor: toText(due), ...sent }
      )
    }
  }

  private logClock(running: RunningSchedule, { last }: ScheduleState): void {
    if (running.hasLoggedClock) {
      return
    }
    running.hasLoggedClock = true
    this.logger.error(
      "A schedule's last message was sent for a time that's still to come, so the clock of this instance is behind, or that of another was ahead. The time is ignored. Synchronise the clocks, such as with NTP.",
      { schedule: running.schedule.id, last, now: toText(Date.now()) }
    )
  }

  /**
   * Waits for the persistence for a limited time, and then gives up on the work
   * @param work what to do, given what's aborted once its time is up
   */
  private async inTime(
    { schedule }: RunningSchedule,
    work: (givenUp: AbortSignal) => Promise<void>
  ): Promise<void> {
    const givenUp = new AbortController()
    const { inTime } = await settleWithin(
      async () =>
        this.workInProgress.runBusWork(async () => work(givenUp.signal)),
      CHECK_TIMEOUT_MS
    )
    if (!inTime) {
      const error = new ScheduleStoreTimedOut(schedule.id, CHECK_TIMEOUT_MS)
      givenUp.abort(error)
      throw error
    }
  }

  /**
   * Waits until fewer than `CHECK_CONCURRENCY` others have a slot
   * @returns what lets the next one begin, or `undefined` if the bus stops first
   */
  private async takeSlot(
    { schedule: { id } }: RunningSchedule,
    stopping: AbortSignal
  ): Promise<(() => void) | undefined> {
    if (stopping.aborted) {
      return undefined
    }
    const slot = { heldBy: id }
    if (this.slots.size < CHECK_CONCURRENCY) {
      this.slots.add(slot)
    } else {
      const longWait = setTimeout(() => {
        this.logger.warn(
          "The schedules of this instance are held up, since the tries of those in heldBy haven't ended. This one's message isn't sent until one does. Check that the database answers.",
          { schedule: id, heldBy: [...this.slots].map(({ heldBy }) => heldBy) }
        )
      }, LONG_WAIT_MS)
      const hasSlot = await new Promise<boolean>(resolve =>
        this.waitingForSlot.push(isNext => {
          if (isNext) {
            this.slots.add(slot)
          }
          resolve(isNext)
        })
      )
      clearTimeout(longWait)
      if (!hasSlot) {
        return undefined
      }
    }
    return () => {
      if (this.slots.delete(slot)) {
        this.waitingForSlot.shift()?.(true)
      }
    }
  }
}

const isAhead = (time: Milliseconds, now: Milliseconds): boolean =>
  time > now + MAX_AHEAD_MS

const toText = (time: Milliseconds): string => new Date(time).toISOString()

const sleepUnlessAborted = async (
  ms: Milliseconds,
  signal: AbortSignal
): Promise<void> => {
  if (signal.aborted) {
    return
  }
  await new Promise<void>(resolve => {
    const wake = () => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', wake)
      resolve()
    }
    // Rounded up, since Node.js cuts a fraction off
    const timeout = setTimeout(wake, Math.ceil(ms))
    signal.addEventListener('abort', wake)
  })
}
