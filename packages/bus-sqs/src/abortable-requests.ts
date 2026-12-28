/**
 * The part of an AWS client that sends requests
 */
interface RequestSender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): unknown
}

/**
 * Keeps track of the requests a transport is waiting for, so that it can wait for them when it's disposed, or end them if
 * AWS doesn't answer. The transport may have been given its clients, so it can't destroy those.
 */
export class AbortableRequests {
  private readonly controller = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()

  /**
   * Gets a client that sends its requests through the one it's given
   * @param client the client to send with, which isn't changed
   */
  through<TClient extends object>(client: TClient): TClient {
    const sender = client as RequestSender
    const send = async (command: unknown): Promise<unknown> => {
      const response = Promise.resolve(
        sender.send(command, { abortSignal: this.controller.signal })
      )
      this.pending.add(response)
      try {
        return await response
      } finally {
        this.pending.delete(response)
      }
    }
    return Object.create(client, { send: { value: send } }) as TClient
  }

  /**
   * Waits for the requests that were sent, whether they fail or not
   */
  async settled(): Promise<void> {
    await Promise.allSettled(this.pending)
  }

  /**
   * Has every request that's waiting reject, and any sent later
   */
  abort(): void {
    this.controller.abort()
  }
}
