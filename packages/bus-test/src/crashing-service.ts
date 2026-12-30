import { Bus, handlerFor, Logger, sleep, Transport } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'

/**
 * How many abandoned deliveries in a row the crash tests allow
 */
export const ABANDONED_MESSAGE_LIMIT = 3

/**
 * What the crash tests send. Nothing else handles it, as on a shared broker they'd get each other's messages.
 */
export const CrashTestCommand = defineCommand(
  '@node-ts/bus-test/crash-test-command'
)<{ value: string }>()

/**
 * The `value` of the `CrashTestCommand` whose handler kills the process
 */
export const CRASHING_VALUE = 'crashing'

/**
 * How long handling any other message takes, and how long the process lives once it handles the crashing one unless
 * `CRASH_AFTER_MS` is set, so that messages received together are still being handled when it's killed
 */
const HANDLING_MS = 500
const DEFAULT_CRASH_AFTER_MS = 200

export const silentLogger: Logger = {
  debug: () => undefined,
  trace: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  fatal: () => undefined
}

/**
 * Starts a bus that's killed while it handles a `CrashTestCommand` whose value is `CRASHING_VALUE`, as when a handler runs out
 * of memory. The process gets no chance to settle anything. Call it from a script that
 * `transportCrashTests` or `transportLeaseTests` runs.
 * @param transport the transport to receive with, whose queue was provisioned
 * @param concurrency how many messages to handle at once
 * @example
 * // src/test/crashing-service.mts
 * await runCrashingService(
 *   new MyTransport({ queueName: process.env.QUEUE_NAME! }),
 *   Number(process.env.CONCURRENCY)
 * )
 */
export const runCrashingService = async (
  transport: Transport,
  concurrency: number
): Promise<void> => {
  const bus = Bus.configure()
    .withLogger(() => silentLogger)
    .withTransport(transport)
    .withConcurrency(concurrency)
    .withAbandonedMessageLimit(ABANDONED_MESSAGE_LIMIT)
    .withHandler(
      handlerFor(CrashTestCommand, async ({ value }) => {
        if (value === CRASHING_VALUE) {
          await sleep(
            Number(process.env.CRASH_AFTER_MS ?? DEFAULT_CRASH_AFTER_MS)
          )
          process.kill(process.pid, 'SIGKILL')
        }
        await sleep(HANDLING_MS)
      })
    )
    .build()
  await bus.initialize()
  await bus.start()
}
