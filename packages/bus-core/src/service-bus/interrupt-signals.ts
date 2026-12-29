import { Milliseconds } from '../util'

/**
 * Marks the listeners of every bus in the process, so that a bus can tell them from the application's. It's a function
 * that returns whether that bus has anything to finish. The symbol is a name and holds nothing, and it's in the global
 * registry only so that two installed versions of this package recognize each other's.
 */
const HAS_WORK_TO_FINISH = Symbol.for(
  '@node-ts/bus-core:interrupt-signal-listener'
)

type InterruptSignalListener = NodeJS.SignalsListener & {
  [HAS_WORK_TO_FINISH]?: () => boolean
}

/**
 * How long signals are taken for repeats of the first. One Ctrl+C can arrive several times: the terminal signals every
 * process it runs, and those that started this one may pass it on. They arrive within about 1 ms from `npm start` in a
 * container or `node --watch`, and 40 ms from nodemon.
 */
const REPEATS_MS: Milliseconds = 1_000

/**
 * Listens for the signals that end the process, for one bus. The first tells the bus to finish. Those that follow within
 * a second are ignored, and then it stops listening, so that the next one ends the process as it would without a bus.
 */
export class InterruptSignals {
  private readonly listeners: [NodeJS.Signals, InterruptSignalListener][]
  private ignoringRepeats: NodeJS.Timeout | undefined

  /**
   * @param signals the signals to listen for
   * @param hasWorkToFinish whether the bus has anything to finish. If no bus in the process does, a signal is left to
   * the application, or to Node.js, which ends the process.
   * @param onInterrupt called once the application's own listeners have been, with whether there are any for that signal
   * @param onOutlived called if the process is still there after a signal that was left to Node.js. Linux ignores a signal
   * that process 1 of a container doesn't listen for.
   */
  constructor(
    signals: NodeJS.Signals[],
    hasWorkToFinish: () => boolean,
    private readonly onInterrupt: (
      signal: NodeJS.Signals,
      applicationListens: boolean
    ) => void,
    private readonly onOutlived: (signal: NodeJS.Signals) => void
  ) {
    this.listeners = signals.map(signal => [
      signal,
      Object.assign(() => this.receive(signal), {
        [HAS_WORK_TO_FINISH]: hasWorkToFinish
      })
    ])
  }

  /**
   * Listens for the next signal, if it isn't already
   */
  listen(): void {
    this.stopIgnoringRepeats()
    this.listeners.forEach(([signal, listener]) => {
      const isListening = process.listeners(signal).includes(listener)
      // Before the application's, since one added with once() is gone by the time the next listener is called
      process.prependListener(signal, listener)
      if (isListening) {
        // Removes the earlier one, and only now: without any listener, Node.js drops a signal that has arrived but that it
        // hasn't called listeners for yet, and the process would run on as if it was never sent (#465)
        process.off(signal, listener)
      }
    })
  }

  /**
   * Stops listening, once repeats of a signal that has arrived can no longer end the process
   */
  close(): void {
    if (!this.ignoringRepeats) {
      this.removeListeners()
    }
  }

  private receive(signal: NodeJS.Signals): void {
    if (this.ignoringRepeats) {
      return
    }
    const listeners: InterruptSignalListener[] = process.listeners(signal)
    const applicationListens = listeners.some(
      listener => !listener[HAS_WORK_TO_FINISH]
    )
    if (!listeners.some(listener => listener[HAS_WORK_TO_FINISH]?.())) {
      this.removeListeners()
      if (!process.listenerCount(signal)) {
        // Nothing listens for it any more, so Node.js ends the process
        process.kill(process.pid, signal)
      }
      if (!applicationListens) {
        // Every bus gets the signal, and the last one kills the process, before this is called
        process.nextTick(() => this.onOutlived(signal))
      }
      return
    }
    this.ignoringRepeats = setTimeout(
      () => this.removeListeners(),
      REPEATS_MS
    ).unref()
    process.nextTick(() => this.onInterrupt(signal, applicationListens))
  }

  private stopIgnoringRepeats(): void {
    clearTimeout(this.ignoringRepeats)
    this.ignoringRepeats = undefined
  }

  private removeListeners(): void {
    this.stopIgnoringRepeats()
    this.listeners.forEach(([signal, listener]) =>
      process.off(signal, listener)
    )
  }
}
