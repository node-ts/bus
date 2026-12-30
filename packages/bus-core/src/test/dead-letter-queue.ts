import {
  InMemoryQueue,
  TransportDeadLetter,
  TransportDeadLetters,
  TransportReadDeadLettersOptions
} from '../transport'

/**
 * An in-memory queue whose dead letters are those it's given, as a broker that services share would return them
 */
export class DeadLetterQueue extends InMemoryQueue {
  readonly replayed: string[] = []
  readonly removed: string[] = []
  /**
   * How many times reading ended, as when the loop over them does, and those then put back
   */
  releases = 0
  isIncomplete = false
  /**
   * Called before one is changed, to make that fail
   */
  onChange: (id: string) => void | Promise<void> = () => undefined

  constructor(
    endpointName: string,
    readonly stored: Partial<TransportDeadLetter>[] = []
  ) {
    super({ receiveTimeoutMs: 100, endpointName })
  }

  override readonly deadLetters: TransportDeadLetters = {
    read: options => this.read(options),
    replay: async ({ id }) => {
      await this.onChange(id)
      this.replayed.push(id)
      return true
    },
    remove: async ({ id }) => {
      await this.onChange(id)
      this.removed.push(id)
      return true
    }
  }

  private async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    try {
      for (const [index, deadLetter] of [...this.stored].entries()) {
        yield {
          id: `id-${index}`,
          failureHeader: undefined,
          messageId: undefined,
          body: undefined,
          raw: undefined,
          ...deadLetter
        }
      }
    } finally {
      this.releases++
      if (this.isIncomplete) {
        onIncomplete?.()
      }
    }
  }
}
