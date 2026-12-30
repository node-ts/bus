import { isRefused } from './aws-error'

/**
 * The most entries SQS and SNS take in one request
 */
const MAX_ENTRIES = 10

/**
 * How long a request counts towards `maxInFlight`, so that one that's slow, or never answered, doesn't hold up the others
 */
const MAX_HOLD_UP_MS = 100

interface Entry<TItem> {
  item: TItem
  size: number
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * How a `RequestBatcher` sends its entries, and when
 */
export interface RequestBatcherOptions<TItem> {
  /**
   * Sends one entry by itself
   */
  sendOne: (item: TItem) => Promise<unknown>
  /**
   * Sends 2 to 10 entries in one request
   * @returns the indexes of those that failed
   */
  sendBatch: (items: TItem[]) => Promise<number[]>
  /**
   * How many requests can be waiting for an answer before entries wait for one of them, to go with others. They don't wait
   * for longer than 100 ms, or once there are 10.
   * @default Infinity
   */
  maxInFlight?: number
  /**
   * The most bytes that the entries of one request can have together
   * @default Infinity
   */
  maxBytes?: number
  /**
   * Whether an error of a batch means that its entries can be sent again
   * @default if AWS refused the request
   */
  canSendAgain?: (error: unknown) => boolean
}

/**
 * Sends entries that are added in the same turn of the event loop in one request. Each has an outcome of its own: one that
 * fails in a batch is sent again by itself, so whoever added it gets the error that it would have got without batches.
 */
export class RequestBatcher<TItem> {
  private readonly waiting: Entry<TItem>[] = []
  private numInFlight = 0
  private isScheduled = false

  constructor(private readonly options: RequestBatcherOptions<TItem>) {}

  /**
   * Sends an entry, with those that are added at the same time
   * @param item what to send
   * @param size how many bytes it counts for
   * @returns once AWS has confirmed this entry
   * @throws the error of AWS for this entry
   */
  async add(item: TItem, size = 0): Promise<void> {
    return new Promise((resolve, reject) => {
      this.waiting.push({ item, size, resolve, reject })
      if (!this.isScheduled) {
        this.isScheduled = true
        setImmediate(() => {
          this.isScheduled = false
          this.sendWaiting()
        })
      }
    })
  }

  private sendWaiting(): void {
    const { maxInFlight = Infinity } = this.options
    while (
      this.waiting.length > 0 &&
      (this.numInFlight < maxInFlight || this.waiting.length >= MAX_ENTRIES)
    ) {
      this.numInFlight++
      let isCounted = true
      const release = () => {
        if (isCounted) {
          isCounted = false
          this.numInFlight--
          this.sendWaiting()
        }
      }
      const overdue = setTimeout(release, MAX_HOLD_UP_MS)
      // It never rejects: the entries do
      void this.sendTogether(this.takeEntries()).then(() => {
        clearTimeout(overdue)
        release()
      })
    }
  }

  /**
   * Takes as many of the entries that wait as fit in a request, and at least one
   */
  private takeEntries(): Entry<TItem>[] {
    const { maxBytes = Infinity } = this.options
    let count = 1
    let bytes = this.waiting[0].size
    while (
      count < Math.min(MAX_ENTRIES, this.waiting.length) &&
      bytes + this.waiting[count].size <= maxBytes
    ) {
      bytes += this.waiting[count].size
      count++
    }
    return this.waiting.splice(0, count)
  }

  private async sendTogether(entries: Entry<TItem>[]): Promise<void> {
    const { sendOne, sendBatch, canSendAgain = isRefused } = this.options
    let alone = entries
    if (entries.length > 1) {
      try {
        const failed = new Set(await sendBatch(entries.map(e => e.item)))
        alone = entries.filter((_, i) => failed.has(i))
        entries.filter((_, i) => !failed.has(i)).forEach(e => e.resolve())
      } catch (error) {
        if (!canSendAgain(error)) {
          entries.forEach(e => e.reject(error))
          return
        }
      }
    }
    await Promise.all(
      alone.map(async e => sendOne(e.item).then(() => e.resolve(), e.reject))
    )
  }
}
