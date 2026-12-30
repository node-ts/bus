import { isRefused } from './aws-error'

/**
 * The most entries SNS takes in one request
 */
const MAX_ENTRIES = 10

/**
 * The one there was when this was loaded. Tests that replace it with a fake one later would otherwise wait forever.
 */
const afterThisTurn = setImmediate

interface Entry<TItem> {
  item: TItem
  size: number
  resolve: () => void
  reject: (error: unknown) => void
}

/**
 * How a `RequestBatcher` sends its entries
 */
export interface RequestBatcherOptions<TItem> {
  /**
   * Sends one entry by itself
   */
  sendOne: (item: TItem) => Promise<unknown>
  /**
   * Sends 2 to 10 entries in one request
   * @returns the indexes of those that AWS confirmed
   */
  sendBatch: (items: TItem[]) => Promise<number[]>
  /**
   * The most bytes that the entries of one request can have together
   */
  maxBytes: number
}

/**
 * Sends entries that are added in the same turn of the event loop in one request. Each has an outcome of its own: one that
 * isn't confirmed in a batch is sent again by itself, so whoever added it gets the error that it would have got without
 * batches.
 */
export class RequestBatcher<TItem> {
  private readonly waiting: Entry<TItem>[] = []

  constructor(private readonly options: RequestBatcherOptions<TItem>) {}

  /**
   * Sends an entry, with those that are added at the same time
   * @param item what to send
   * @param size how many bytes it counts for
   * @returns once AWS has confirmed this entry
   * @throws the error of AWS for this entry, or for its whole request if that was throttled or not answered
   */
  async add(item: TItem, size: number): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.waiting.length === 0) {
        afterThisTurn(() => this.sendWaiting())
      }
      this.waiting.push({ item, size, resolve, reject })
    })
  }

  private sendWaiting(): void {
    while (this.waiting.length > 0) {
      // It never rejects: the entries do
      void this.sendTogether(this.takeEntries())
    }
  }

  /**
   * Takes as many of the entries that wait as fit in a request, and at least one
   */
  private takeEntries(): Entry<TItem>[] {
    let count = 1
    let bytes = this.waiting[0].size
    while (
      count < Math.min(MAX_ENTRIES, this.waiting.length) &&
      bytes + this.waiting[count].size <= this.options.maxBytes
    ) {
      bytes += this.waiting[count].size
      count++
    }
    return this.waiting.splice(0, count)
  }

  private async sendTogether(entries: Entry<TItem>[]): Promise<void> {
    const { sendOne, sendBatch } = this.options
    let alone = entries
    if (entries.length > 1) {
      try {
        const confirmed = new Set(await sendBatch(entries.map(e => e.item)))
        alone = entries.filter((_, i) => !confirmed.has(i))
        entries.filter((_, i) => confirmed.has(i)).forEach(e => e.resolve())
      } catch (error) {
        // AWS may have carried out a request that it didn't refuse, so sending again could send twice
        if (!isRefused(error)) {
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
