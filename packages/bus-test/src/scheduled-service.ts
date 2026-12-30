import {
  Bus,
  BusInstance,
  defineSchedule,
  handlerFor,
  InMemoryQueue,
  Persistence,
  Schedule
} from '@node-ts/bus-core'
import {
  Command,
  defineCommand,
  MessageAttributes
} from '@node-ts/bus-messages'
import { silentLogger } from './crashing-service'

/**
 * What the recurring message tests send
 */
export const ScheduledTestCommand = defineCommand(
  '@node-ts/bus-test/scheduled-test-command'
)<{ scheduledFor: string }>()

/**
 * A message that a schedule sent, as its transport was given it
 */
export interface SentOccurrence {
  scheduledFor: number
  messageId: string
}

/**
 * Where `runScheduledService` kills its process: in the transaction of an occurrence, once that's committed, or once the
 * broker has the message
 */
export type CrashPoint = 'in-transaction' | 'after-commit' | 'after-send'

/**
 * How far the clock of `runScheduledService` is ahead, so that its process is the first to send
 */
const AHEAD_MS = 300

/**
 * Creates a schedule that's due far more often than `defineSchedule()` allows, since tests can't wait for a minute
 */
export const createFrequentSchedule = (
  every: number,
  onCreate: () => void = () => undefined
): Schedule => ({
  ...defineSchedule('frequent', {
    every: 60_000,
    send: ({ scheduledFor }) => {
      onCreate()
      return ScheduledTestCommand({ scheduledFor: scheduledFor.toISOString() })
    }
  }),
  every
})

/**
 * An in-memory queue that reports what's sent to it. A message with the same id may be sent twice, unlike handled twice.
 */
export class ScheduledTestQueue extends InMemoryQueue {
  constructor(
    private readonly onSend: (sent: SentOccurrence) => Promise<void> | void
  ) {
    super({ receiveTimeoutMs: 50 })
  }

  async send<TCommand extends Command>(
    command: TCommand,
    attributes?: MessageAttributes
  ): Promise<void> {
    const { scheduledFor } = command as unknown as { scheduledFor: string }
    await this.onSend({
      scheduledFor: Date.parse(scheduledFor),
      messageId: attributes!.messageId!
    })
    await super.send(command, attributes)
  }
}

/**
 * Creates one instance of a service with a schedule
 */
export const createScheduledBus = (
  persistence: Persistence,
  schedule: Schedule,
  onSend: (sent: SentOccurrence) => Promise<void> | void
): BusInstance =>
  Bus.configure()
    .withLogger(() => silentLogger)
    .withInterruptSignals([])
    .withTransport(new ScheduledTestQueue(onSend))
    .withPersistence(persistence)
    .withHandler(handlerFor(ScheduledTestCommand, () => undefined))
    .withSchedule(schedule)
    .build()

/**
 * Starts an instance that's killed as it sends its second message, at the point in the `CRASH_POINT` environment variable. It
 * tells the process that started it about each message sent. Call it from a script that `recurringMessageTests` runs.
 * @param persistence a persistence that uses the store in the `STORE` environment variable, which was provisioned
 * @example
 * // src/test/scheduled-service.mts
 * await runScheduledService(new MyPersistence({ database: process.env.STORE! }))
 */
export const runScheduledService = async (
  persistence: Persistence
): Promise<void> => {
  const crashPoint = process.env.CRASH_POINT as CrashPoint
  const now = Date.now.bind(Date)
  Date.now = () => now() + AHEAD_MS
  const die = () => process.kill(process.pid, 'SIGKILL')
  let numSent = 0

  const schedule = createFrequentSchedule(
    Number(process.env.EVERY_MS),
    () => numSent === 1 && crashPoint === 'in-transaction' && die()
  )
  const bus = createScheduledBus(persistence, schedule, async sent => {
    if (numSent === 1 && crashPoint === 'after-commit') {
      die()
    }
    await new Promise<void>((resolve, reject) =>
      process.send!(sent, (error: Error | null) =>
        error ? reject(error) : resolve()
      )
    )
    if (++numSent === 2) {
      die()
    }
  })
  await bus.initialize()
  await bus.start()
}
