/**
 * The part of an AWS client that sends requests
 */
interface RequestSender {
  send(command: unknown, options?: { abortSignal?: AbortSignal }): unknown
}

/**
 * Gets a signal that's aborted when either of two is. `AbortSignal.any()` does too, but each one it makes keeps some memory
 * for as long as the transport's signal exists.
 * @param transportSignal ends every request of a transport
 * @param requestSignal ends one request, if it has a signal of its own
 * @returns the signal, and a function to call once the request is settled, which stops listening to both
 */
const linkSignals = (
  transportSignal: AbortSignal,
  requestSignal: AbortSignal | undefined
): { signal: AbortSignal; unlink: () => void } => {
  if (!requestSignal) {
    return { signal: transportSignal, unlink: () => undefined }
  }
  const linked = new AbortController()
  const signals = [transportSignal, requestSignal]
  const onAbort = () =>
    linked.abort(signals.find(({ aborted }) => aborted)?.reason)
  signals.forEach(signal => signal.addEventListener('abort', onAbort))
  if (signals.some(({ aborted }) => aborted)) {
    onAbort()
  }
  return {
    signal: linked.signal,
    unlink: () =>
      signals.forEach(signal => signal.removeEventListener('abort', onAbort))
  }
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
   * @param client the client to send with, which isn't changed. The `abortSignal` of a request can end it sooner.
   */
  through<TClient extends object>(client: TClient): TClient {
    const sender = client as RequestSender
    const send: RequestSender['send'] = async (command, options) => {
      const { signal, unlink } = linkSignals(
        this.controller.signal,
        options?.abortSignal
      )
      try {
        return await this.track(
          Promise.resolve(sender.send(command, { abortSignal: signal }))
        )
      } finally {
        unlink()
      }
    }
    return Object.create(client, { send: { value: send } }) as TClient
  }

  /**
   * Has `settled()` also wait for work that hasn't sent its requests yet
   * @param work resolves or rejects once its requests are answered
   */
  async track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work)
    try {
      return await work
    } finally {
      this.pending.delete(work)
    }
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
