interface Waiting<TItem> {
  readonly item: TItem
  readonly resolve: () => void
  readonly reject: (error: unknown) => void
}

interface Batch<TItem> {
  waiting: Waiting<TItem>[]
  requestCount: number
}

/**
 * Has things that are asked for at the same moment share a request. One that comes by itself is sent at once. While several
 * requests are in progress, the next ones wait, and then go together.
 */
export class RequestBatcher<TItem> {
  private readonly batches = new Map<string, Batch<TItem>>()

  /**
   * @param request makes a request for several items with the same key
   * @param limits how many items and bytes a request can have, and how many requests are made at once for each key. An item
   * that's larger goes by itself.
   * @param sizeOf gets the bytes of an item
   */
  constructor(
    private readonly request: (items: TItem[]) => Promise<void>,
    private readonly limits: { items: number; bytes: number; requests: number },
    private readonly sizeOf: (item: TItem) => number = () => 0
  ) {}

  /**
   * Adds an item to a request
   * @param key only items with the same one go together
   * @returns once the request was answered. It rejects if that did.
   */
  async add(key: string, item: TItem): Promise<void> {
    const batch = this.batches.get(key) ?? { waiting: [], requestCount: 0 }
    this.batches.set(key, batch)
    return new Promise((resolve, reject) => {
      batch.waiting.push({ item, resolve, reject })
      if (batch.waiting.length === 1) {
        // After the others that are added in the same go
        setImmediate(() => this.flush(key, batch))
      }
    })
  }

  private flush(key: string, batch: Batch<TItem>): void {
    while (batch.waiting.length && batch.requestCount < this.limits.requests) {
      // It settles every item it takes, and never rejects
      void this.send(key, batch)
    }
    if (!batch.waiting.length && !batch.requestCount) {
      this.batches.delete(key)
    }
  }

  private async send(key: string, batch: Batch<TItem>): Promise<void> {
    const sent = this.takeFrom(batch)
    batch.requestCount++
    try {
      await this.request(sent.map(({ item }) => item))
      sent.forEach(({ resolve }) => resolve())
    } catch (error) {
      sent.forEach(({ reject }) => reject(error))
    } finally {
      batch.requestCount--
      this.flush(key, batch)
    }
  }

  private takeFrom({ waiting }: Batch<TItem>): Waiting<TItem>[] {
    let count = 0
    let bytes = 0
    while (count < Math.min(waiting.length, this.limits.items)) {
      bytes += this.sizeOf(waiting[count].item)
      if (count && bytes > this.limits.bytes) {
        break
      }
      count++
    }
    return waiting.splice(0, count)
  }
}
