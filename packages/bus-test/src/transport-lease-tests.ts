import {
  Bus,
  BusConfiguration,
  BusInstance,
  HandlerContext,
  handlerFor,
  MessageLeaseEnded,
  MessageLeaseEndReason,
  Milliseconds,
  sleep,
  Transport
} from '@node-ts/bus-core'
import { EventEmitter, once } from 'node:events'
import { CrashTestCommand, silentLogger } from './crashing-service'
import { runUntilKilled } from './run-until-killed'

const VALUE = 'long'

/**
 * How much longer than its lease a message may take to be delivered again: the time a transport takes to look for messages
 * again, on a busy machine
 */
const SLACK_MS = 3_000

/**
 * A suite of tests of a message that's handled for longer than its lease, for a transport that implements `leaseMs` and
 * `renewLease()`. Several buses and a process that's killed share its queues.
 * @param createTransport Creates a transport that reads the queue it's given
 * @param leaseMs how long the transport holds a message for. Keep it short, such as 1 or 2 seconds, since the suite waits for
 * about ten of them.
 * @param script the path of a script that calls `runCrashingService` with a transport for the queue in the `QUEUE_NAME`
 * environment variable
 * @param env other environment variables the script needs, such as its lease
 */
export const transportLeaseTests = (
  createTransport: (queueName: string) => Transport,
  leaseMs: Milliseconds,
  script: string,
  env: NodeJS.ProcessEnv
): void => {
  jest.setTimeout(60_000)

  /**
   * Builds a bus that isn't started yet, on a queue of its own
   */
  const createBus = async (
    queueName: string,
    handle: (ctx: HandlerContext) => Promise<void> | void,
    configure = (configuration: BusConfiguration) => configuration
  ): Promise<BusInstance> => {
    const bus = configure(
      Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport(queueName))
        .withHandler(
          handlerFor(CrashTestCommand, async (_message, _attributes, ctx) =>
            handle(ctx)
          )
        )
        .withAutoProvision()
    ).build()
    await bus.initialize()
    return bus
  }

  describe('when a handler takes four times the lease, with a second bus on the queue', () => {
    const events = new EventEmitter()
    const signals: AbortSignal[] = []
    let buses: BusInstance[]

    beforeAll(async () => {
      const handle = async (ctx: HandlerContext) => {
        signals.push(ctx.signal!)
        await sleep(4 * leaseMs)
        events.emit('handled')
      }
      buses = [
        await createBus('bus-lease-renewed', handle),
        await createBus('bus-lease-renewed', handle)
      ]
      await Promise.all(buses.map(async bus => bus.start()))
      const handled = once(events, 'handled')
      await buses[0].send(CrashTestCommand({ value: VALUE }))
      await handled
      // Until it would be delivered again, if it wasn't deleted
      await sleep(1.5 * leaseMs)
    })

    afterAll(async () => {
      await Promise.all(buses.map(async bus => bus.dispose()))
    })

    it('should handle the message once', () => {
      expect(signals).toHaveLength(1)
    })

    it('should not tell the handler to stop', () => {
      expect(signals[0].aborted).toEqual(false)
    })
  })

  describe('when a handler takes longer than withMaxLeaseRenewal()', () => {
    const events = new EventEmitter()
    const startedAt: number[] = []
    let reason: MessageLeaseEnded
    let abortedAt: number
    let bus: BusInstance

    beforeAll(async () => {
      bus = await createBus(
        'bus-lease-maximum',
        async ({ signal }) => {
          startedAt.push(performance.now())
          if (startedAt.length > 1) {
            events.emit('delivered again')
            return
          }
          const redelivered = once(events, 'delivered again')
          await once(signal!, 'abort')
          abortedAt = performance.now()
          reason = signal!.reason as MessageLeaseEnded
          await redelivered
        },
        configuration =>
          configuration.withConcurrency(2).withMaxLeaseRenewal(leaseMs)
      )
      await bus.start()
      const redelivered = once(events, 'delivered again')
      await bus.send(CrashTestCommand({ value: VALUE }))
      await redelivered
    })

    afterAll(async () => bus.dispose())

    it('should tell the handler to stop', () => {
      expect(reason).toBeInstanceOf(MessageLeaseEnded)
      expect(reason.why).toEqual(MessageLeaseEndReason.MaximumReached)
    })

    it('should tell it after the maximum, and before the message is delivered again', () => {
      expect(abortedAt - startedAt[0]).toBeGreaterThanOrEqual(leaseMs)
      expect(startedAt[1]).toBeGreaterThan(abortedAt)
    })

    it('should deliver the message again within one lease of the last renewal', () => {
      expect(startedAt[1] - startedAt[0]).toBeGreaterThan(1.5 * leaseMs)
      expect(startedAt[1] - startedAt[0]).toBeLessThan(2 * leaseMs + SLACK_MS)
    })
  })

  describe('when a process is killed after it renewed a message several times', () => {
    const events = new EventEmitter()
    let bus: BusInstance
    let exit: unknown
    let killedAt: number
    let deliveredAfterMs: number

    beforeAll(async () => {
      const queueName = 'bus-lease-killed'
      bus = await createBus(queueName, () => {
        deliveredAfterMs = performance.now() - killedAt
        events.emit('delivered again')
      })
      await bus.send(CrashTestCommand({ value: 'crashing' }))
      const redelivered = once(events, 'delivered again')
      exit = await runUntilKilled(script, {
        ...env,
        QUEUE_NAME: queueName,
        CONCURRENCY: '1',
        CRASH_AFTER_MS: String(2.5 * leaseMs)
      })
      killedAt = performance.now()
      await bus.start()
      await redelivered
    })

    afterAll(async () => bus.dispose())

    it('should have held it until it was killed', () => {
      expect(exit).toEqual('SIGKILL')
      expect(deliveredAfterMs).toBeGreaterThan(0.3 * leaseMs)
    })

    it('should deliver it again within one lease', () => {
      expect(deliveredAfterMs).toBeLessThan(leaseMs + SLACK_MS)
    })
  })
}
