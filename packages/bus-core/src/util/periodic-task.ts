import { Logger } from '../logger'
import { serializeError } from './serialize-error'

/**
 * Work that's repeated while a bus runs, such as removing old inbox records
 */
export interface PeriodicTask {
  /**
   * Names the task in logs
   */
  name: string
  /**
   * How long after the task last finished it runs again
   */
  intervalMs: number
  /**
   * Up to this long is added at random to each wait, including the wait for the first run after the runner starts, so
   * processes started together don't run it at once
   */
  jitterMs: number
  /**
   * Does the task. If it throws, the error is logged and it runs again after `intervalMs`.
   * @param signal aborted when the runner stops. `stop()` waits for the task, so stop at the next chance, such as
   * between batches.
   */
  run: (signal: AbortSignal) => Promise<void>
}

/**
 * Runs a task on a timer, one run at a time
 */
export class PeriodicTaskRunner {
  private isRunning = false
  private timer: NodeJS.Timeout | undefined
  /**
   * The run in progress, which `stop()` waits for
   */
  private currentRun: Promise<void> | undefined
  /**
   * Aborted by `stop()`, so the run in progress stops early
   */
  private abort = new AbortController()

  constructor(
    private readonly task: PeriodicTask,
    private readonly logger: Logger
  ) {}

  /**
   * Schedules the first run, within the task's jitter. Does nothing if it's already running.
   */
  start(): void {
    if (this.isRunning) {
      return
    }
    this.isRunning = true
    this.abort = new AbortController()
    this.schedule(0)
  }

  /**
   * Cancels the next run, and tells one in progress to stop and waits for it
   */
  async stop(): Promise<void> {
    if (!this.isRunning) {
      return
    }
    this.isRunning = false
    clearTimeout(this.timer)
    this.timer = undefined
    this.abort.abort()
    await this.currentRun
  }

  /**
   * Schedules the next run
   * @param delayMs how long to wait, before the jitter is added
   */
  private schedule(delayMs: number): void {
    this.timer = setTimeout(
      () => {
        this.timer = undefined
        this.currentRun = this.run()
      },
      delayMs + Math.random() * this.task.jitterMs
    )
  }

  /**
   * Runs the task, then schedules the next run unless it has been stopped. It never throws.
   */
  private async run(): Promise<void> {
    const { name, intervalMs } = this.task
    const { signal } = this.abort
    try {
      await this.task.run(signal)
    } catch (error) {
      if (!signal.aborted) {
        this.logger.warn(
          `Failed to run ${name}. It runs again in ${intervalMs}ms.`,
          { task: name, error: serializeError(error) }
        )
      }
    } finally {
      this.currentRun = undefined
      if (this.isRunning) {
        this.schedule(intervalMs)
      }
    }
  }
}
