import {
  Bus,
  BusConfiguration,
  BusInstance,
  deadLetter,
  HandlerContext,
  handlerFor,
  MessageLeaseEnded,
  MessageLeaseEndReason,
  Milliseconds,
  retry,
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
 * What a transport can't be tested for
 */
export interface TransportLeaseTestOptions {
  /**
   * Whether the transport has `deadLetters`, which the suite counts them with. Set it to false for one that can't list them:
   * the check that a handler that outlasts the lease and then fails adds no second dead letter is then shown as skipped,
   * so test that yourself.
   * @default true
   */
  listsDeadLetters?: boolean | undefined
}

/**
 * A suite of tests of a message that's handled for longer than its lease, for a transport that implements `leaseMs` and
 * `renewLease()`. Several buses and a process that's killed share its queues. It also checks that a handler that outlasts the
 * lease and then fails adds no second dead letter, and has a message that was handled meanwhile not delivered again.
 * @param createTransport Creates a transport that reads the queue it's given
 * @param leaseMs how long the transport holds a message for. Keep it short, such as 1 or 2 seconds, since the suite waits for
 * about ten of them.
 * @param script the path of a script that calls `runCrashingService` with a transport for the queue in the `QUEUE_NAME`
 * environment variable
 * @param env other environment variables the script needs, such as its lease
 * @param options what the transport can't be tested for
 */
export const transportLeaseTests = (
  createTransport: (queueName: string) => Transport,
  leaseMs: Milliseconds,
  script: string,
  env: NodeJS.ProcessEnv,
  { listsDeadLetters = true }: TransportLeaseTestOptions = {}
): void => {
  jest.setTimeout(60_000)

  /**
   * Builds a bus that isn't started yet, on a queue of its own
   */
  const createBus = async (
    queueName: string,
    handle: (ctx: HandlerContext) => Promise<void> | void,
    configure = (configuration: BusConfiguration) => configuration,
    transport = createTransport(queueName)
  ): Promise<BusInstance> => {
    const bus = configure(
      Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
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

  describe('when a handler outlasts its lease and then fails, once its message was delivered again', () => {
    /**
     * Has the first delivery fail after the second has been settled, and then waits for whatever that could leave
     * @returns how often the message was delivered, what it was settled with, and how many dead letters there are, if the
     * transport can list them
     */
    const outlast = async (
      queueName: string,
      settleSecond: 'deleteMessage' | 'fail',
      configure: (configuration: BusConfiguration) => BusConfiguration
    ) => {
      const events = new EventEmitter()
      const transport = createTransport(queueName)
      for (const settle of [
        'deleteMessage',
        'returnMessage',
        'fail'
      ] as const) {
        const original = transport[settle].bind(transport) as (
          ...args: unknown[]
        ) => Promise<void>
        transport[settle] = async (...args: unknown[]) => {
          try {
            await original(...args)
          } finally {
            events.emit('settled', settle)
          }
        }
      }
      const settled: string[] = []
      events.on('settled', settle => settled.push(settle))
      let deliveries = 0
      const bus = await createBus(
        queueName,
        async () => {
          if (++deliveries === 1) {
            await once(events, 'settled')
            throw new Error('too late')
          }
          if (settleSecond === 'fail') {
            throw new Error('fails')
          }
        },
        configuration =>
          configure(configuration.withConcurrency(2).withMaxLeaseRenewal(0)),
        transport
      )
      await bus.start()
      await bus.send(CrashTestCommand({ value: VALUE }))
      while (settled.length < 2) {
        await once(events, 'settled')
      }
      // Until a message that was put back would be delivered
      await sleep(1.5 * leaseMs)
      const numDeadLetters = listsDeadLetters
        ? (await bus.listDeadLetters({ limit: 100 })).deadLetters.length
        : undefined
      await bus.dispose()
      return { deliveries, numDeadLetters, settled }
    }

    const itIfListed = listsDeadLetters ? it : it.skip
    itIfListed('should keep one dead letter of it', async () => {
      const { deliveries, numDeadLetters, settled } = await outlast(
        'bus-lease-dead-letter',
        'fail',
        configuration => configuration.withRecoverability(() => deadLetter())
      )
      expect(settled[0]).toEqual('fail')
      expect(deliveries).toEqual(2)
      expect(numDeadLetters).toEqual(1)
    })

    it('should not retry it, if it was handled meanwhile', async () => {
      const { deliveries, settled } = await outlast(
        'bus-lease-retry',
        'deleteMessage',
        configuration => configuration.withRecoverability(() => retry(0))
      )
      expect(settled[0]).toEqual('deleteMessage')
      expect(deliveries).toEqual(2)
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
