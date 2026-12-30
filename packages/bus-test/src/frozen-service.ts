import {
  Bus,
  HandlerContext,
  handlerFor,
  InMemoryQueue,
  Persistence
} from '@node-ts/bus-core'
import { once } from 'node:events'
import { CrashTestCommand, silentLogger } from './crashing-service'

const SHUTDOWN_TIMEOUT_MS = 2_000

/**
 * Starts a bus whose database stops answering while a handler uses its transaction, and disposes it. Call it from a script
 * that's run with `runUntilKilled()`, in a process of its own, to check that nothing keeps that running. The script is asked
 * to freeze the database with a message, and carries on when it's sent one.
 *
 * It ends with exit code 0 if `dispose()` resolved within `withShutdownTimeout()`, and the handler's query then rejected.
 * @param persistence reaches its database through an `UnreliableServer` of the parent process
 * @param query runs a query in the handler's transaction
 */
export const runFrozenService = async (
  persistence: Persistence,
  query: (ctx: HandlerContext) => Promise<unknown>
): Promise<void> => {
  const isFrozen = Promise.withResolvers<void>()
  let hasRejected = false
  const bus = Bus.configure()
    .withLogger(() => silentLogger)
    .withTransport(new InMemoryQueue())
    .withPersistence(persistence)
    .withOutbox()
    .withAutoProvision()
    .withShutdownTimeout(SHUTDOWN_TIMEOUT_MS)
    .withHandler(
      handlerFor(CrashTestCommand, async (_message, _attributes, ctx) => {
        process.send!('freeze')
        await once(process, 'message')
        process.disconnect()
        isFrozen.resolve()
        try {
          await query(ctx)
        } catch (error) {
          hasRejected = true
          throw error
        }
      })
    )
    .build()
  await bus.initialize()
  await bus.start()
  await bus.send(CrashTestCommand({ value: 'frozen' }))
  await isFrozen.promise
  const startedAt = performance.now()
  await bus.dispose()
  const isInTime = performance.now() - startedAt < SHUTDOWN_TIMEOUT_MS + 1_500
  process.once('exit', () => {
    process.exitCode = isInTime && hasRejected ? 0 : 1
  })
}
