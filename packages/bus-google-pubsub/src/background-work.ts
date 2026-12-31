/**
 * Work that nobody waits for until there's too much of it
 */
export class BackgroundWork {
  private readonly work = new Set<Promise<void>>()
  private readonly waitingForRoom: (() => void)[] = []

  /**
   * @param limit how much can be in progress before whoever adds more waits
   */
  constructor(private readonly limit: number) {}

  /**
   * Adds work that has begun, and that never rejects
   * @returns once there's room for more
   */
  async add(work: Promise<void>): Promise<void> {
    const tracked = work.finally(() => {
      this.work.delete(tracked)
      this.waitingForRoom.shift()?.()
    })
    this.work.add(tracked)
    if (this.work.size > this.limit) {
      await new Promise<void>(resolve => this.waitingForRoom.push(resolve))
    }
  }

  /**
   * Waits until all of it is done, with what's added meanwhile
   */
  async flush(): Promise<void> {
    while (this.work.size) {
      await Promise.all(this.work)
    }
  }
}
