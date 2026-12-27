import { InMemoryMessage, InMemoryQueue, TransportMessage } from '../transport'
import { DisposeOptions } from '../util'

export type LifecycleStep =
  'connect' | 'initialize' | 'start' | 'stop' | 'dispose'

/**
 * An in-memory queue that records each step of its lifecycle, and can hold or fail the next one, like a broker that
 * doesn't answer or can't be reached
 */
export class LifecycleQueue extends InMemoryQueue {
  /**
   * The steps the bus has called, in order
   */
  readonly steps: LifecycleStep[] = []
  /**
   * What the next call of a step does before it carries on
   */
  readonly next: Partial<Record<LifecycleStep, () => Promise<void>>> = {}
  /**
   * Whether a step was called while `connect()`, `start()` or `stop()` was still running
   */
  hasOverlapped = false
  /**
   * What settling a message does before it carries on
   */
  settling: (() => Promise<void>) | undefined
  /**
   * Whether the signal of the last `dispose()` was aborted when it was called
   */
  wasOutOfTime: boolean | undefined
  private running: LifecycleStep | undefined

  constructor() {
    super({ receiveTimeoutMs: 50 })
  }

  async connect(): Promise<void> {
    await this.run('connect')
  }

  async initialize(
    options: Parameters<InMemoryQueue['initialize']>[0]
  ): Promise<void> {
    await this.run('initialize')
    await super.initialize(options)
  }

  async start(): Promise<void> {
    await this.run('start')
  }

  async stop(): Promise<void> {
    await this.run('stop')
  }

  async dispose(options?: DisposeOptions): Promise<void> {
    this.wasOutOfTime = options?.signal.aborted
    await this.run('dispose')
    await super.dispose()
  }

  async deleteMessage(
    message: TransportMessage<InMemoryMessage>
  ): Promise<void> {
    await this.settling?.()
    await super.deleteMessage(message)
  }

  count(step: LifecycleStep): number {
    return this.steps.filter(called => called === step).length
  }

  private async run(step: LifecycleStep): Promise<void> {
    this.steps.push(step)
    this.hasOverlapped ||= !!this.running
    this.running = step
    const next = this.next[step]
    delete this.next[step]
    try {
      await next?.()
    } finally {
      this.running = undefined
    }
  }
}
