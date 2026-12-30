import type { DelayedDelivery } from '../outgoing-message/delayed-delivery'
import type { MessageLease } from '../recoverability/message-lease'
import { BusState } from '../service-bus/bus-state'
import type { Transport } from '../transport'
import type { Persistence } from '../workflow/persistence'
import { BusHealth } from './bus-health'
import { ConnectionHealth } from './connection-health'
import { RequestTracker, toCode, UNHEALTHY_AFTER_MS } from './request-tracker'

/**
 * How long after its last failure a read that's pending is taken to wait for a message. The bus reads again within half a
 * second, so a queue that still can't be read would have failed again by then.
 */
const READ_WORKS_AFTER_MS = 30_000

const UNKNOWN: ConnectionHealth = { status: 'unknown' }

/**
 * From what's worst to what says the least
 */
const STATUSES = ['failed', 'down', 'up', 'unknown'] as const

const toDate = (value: unknown): Date | undefined =>
  value instanceof Date && !Number.isNaN(+value) ? value : undefined

/**
 * Asks an adapter for its health. It may not have the method, such as an older one, or one of the application's own. That
 * one may also throw, or return something else, so only what's expected is copied.
 */
const healthOf = (
  adapter: Pick<Transport | Persistence, 'connectionHealth'>
): ConnectionHealth => {
  try {
    const { status, since, answeredAt, reason, code } =
      adapter.connectionHealth?.() ?? UNKNOWN
    return STATUSES.includes(status)
      ? {
          status,
          since: toDate(since),
          answeredAt: toDate(answeredAt),
          reason: typeof reason === 'string' ? reason : undefined,
          code: toCode(code)
        }
      : UNKNOWN
  } catch {
    return UNKNOWN
  }
}

/**
 * Combines what's known of one part. It's as bad as the worst of it, and has been since the first of that.
 */
const combine = (...parts: ConnectionHealth[]): ConnectionHealth => {
  const status =
    STATUSES.find(each => parts.some(part => part.status === each)) ?? 'unknown'
  const worst = parts.filter(part => part.status === status)
  const sinces = worst.flatMap(({ since }) => (since ? [+since] : []))
  const answers = parts.flatMap(({ answeredAt }) =>
    answeredAt ? [+answeredAt] : []
  )
  return {
    status,
    ...(sinces.length ? { since: new Date(Math.min(...sinces)) } : {}),
    ...(answers.length ? { answeredAt: new Date(Math.max(...answers)) } : {}),
    ...pick('reason', worst),
    ...pick('code', worst)
  }
}

const pick = (key: 'reason' | 'code', parts: ConnectionHealth[]) => {
  const value = parts.find(part => part[key])?.[key]
  return value ? { [key]: value } : {}
}

const isUnhealthy = ({ status, since }: ConnectionHealth): boolean =>
  status === 'failed' ||
  // Without a time, there's no telling that it has only just gone down
  (status === 'down' &&
    Date.now() - +(since ?? -Infinity) >= UNHEALTHY_AFTER_MS)

/**
 * Where the bus is in its lifecycle
 */
export interface BusLifecycle {
  state: BusState
  isInitialized: boolean
  isDisposed: boolean
  /**
   * Whether its connections are being closed, or have been
   */
  isClosed: boolean
}

/**
 * Works out `bus.health()` from what the bus and its adapters already know. It asks no broker or database anything, and
 * has no timer, so it costs nothing until it's called.
 */
export class HealthReporter {
  private readonly reads: RequestTracker
  private startedAt = Infinity
  /**
   * Whether the bus has been seen receiving since it was last started
   */
  private hasReceived = false

  /**
   * @param getLifecycle where the bus is in its lifecycle
   * @param leases the messages the bus is handling
   * @param options whether the bus can be started, whether it's a scheduler, and how many messages it handles at once
   */
  constructor(
    private readonly transport: Pick<Transport, 'connectionHealth'>,
    private readonly persistence: Pick<Persistence, 'connectionHealth'>,
    private readonly delayedDelivery: Pick<DelayedDelivery, 'health'>,
    private readonly getLifecycle: () => BusLifecycle,
    private readonly leases: ReadonlyMap<
      unknown,
      Pick<MessageLease, 'startedAt'>
    >,
    private readonly options: {
      canStart: boolean
      scheduler: boolean
      concurrency: number
    }
  ) {
    this.reads = new RequestTracker({
      reason: 'Messages could not be read from the queue',
      forgetAfterMs: READ_WORKS_AFTER_MS,
      // A read can go on waiting for a message once the broker answers again
      lastAnswer: () => healthOf(transport).answeredAt
    })
  }

  /**
   * Called before the transport starts, since what was seen before says nothing about it
   */
  starting(): void {
    this.startedAt = Date.now()
    this.hasReceived = false
    this.reads.reset()
  }

  /**
   * Reads the next message from the transport, and remembers whether that worked
   */
  async trackRead<T>(read: () => Promise<T>): Promise<T> {
    return this.reads.track(read)
  }

  /**
   * It never throws, whatever the adapters do
   */
  report(): BusHealth {
    const { canStart, scheduler, concurrency } = this.options
    const { state, isInitialized, isDisposed, isClosed } = this.getLifecycle()
    const isStarted = state === BusState.Started
    const reported = isClosed ? UNKNOWN : healthOf(this.transport)
    const stored = isClosed ? UNKNOWN : healthOf(this.persistence)
    const dispatching = this.delayedDelivery.health
    const claims = combine(...((isStarted && dispatching?.claims) || []))

    const transport = combine(
      reported,
      ...(isStarted && !scheduler ? [this.reads.health] : [])
    )
    const persistence = combine(
      // Nothing about a persistence can only be fixed by a restart
      stored.status === 'failed' ? { ...stored, status: 'down' } : stored,
      claims
    )
    const dispatcher =
      canStart && dispatching
        ? combine(claims, ...(isStarted ? [dispatching.sends] : []))
        : undefined

    if (isStarted && !this.hasReceived) {
      this.hasReceived = scheduler
        ? this.isSinceStart(claims.answeredAt)
        : this.isReceiving(reported)
    }
    // A connection that's closed on purpose isn't given up on
    const live = isDisposed || transport.status !== 'failed'
    const ready =
      live &&
      isInitialized &&
      !isDisposed &&
      (canStart ? isStarted && this.hasReceived : true)
    const isHealthy =
      ready &&
      ![transport, persistence, dispatcher].some(
        part => part && isUnhealthy(part)
      )
    return {
      live,
      ready,
      status: isHealthy ? 'healthy' : 'unhealthy',
      state,
      transport,
      persistence,
      ...(dispatcher ? { dispatcher } : {}),
      handling: {
        messages: this.leases.size,
        concurrency,
        longestMs: this.longestMs()
      }
    }
  }

  /**
   * Whether messages can be read from the queue, or could since the bus was started
   */
  private isReceiving({ status, answeredAt }: ConnectionHealth): boolean {
    const { reads } = this
    if (this.isSinceStart(answeredAt) || this.isSinceStart(reads.answeredAt)) {
      return true
    }
    if (reads.isFailing) {
      return false
    }
    return (
      (status === 'up' && !answeredAt) ||
      // All there is to go by is that a read waits rather than fails
      (status === 'unknown' && reads.waitingMs >= UNHEALTHY_AFTER_MS)
    )
  }

  private isSinceStart(answeredAt: Date | undefined): boolean {
    return !!answeredAt && +answeredAt >= this.startedAt
  }

  private longestMs(): number {
    const startedAts = [...this.leases.values()].map(
      ({ startedAt }) => startedAt
    )
    return startedAts.length
      ? Math.round(performance.now() - Math.min(...startedAts))
      : 0
  }
}
