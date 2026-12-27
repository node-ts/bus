/**
 * Closes a connection cleanly, or destroys it if that isn't done by the time a signal is aborted. For the `dispose()` of a
 * transport or persistence.
 * @param close closes it cleanly. Once it's destroyed, this isn't waited for, and may reject.
 * @param destroy ends it at once, with anything that's waiting on it.
 * @param signal the signal that `dispose()` was given. Without one, it waits for `close` for as long as that takes.
 * @throws the error of `close`, if it rejects before the signal is aborted, or of `destroy`
 * @example
 * async dispose({ signal }: DisposeOptions): Promise<void> {
 *   await closeOrDestroy(
 *     async () => this.client.close(),
 *     () => this.client.destroy(),
 *     signal
 *   )
 * }
 */
export const closeOrDestroy = async (
  close: () => Promise<unknown>,
  destroy: () => void,
  signal: AbortSignal | undefined
): Promise<void> => {
  if (!signal) {
    await close()
    return
  }
  let onAbort: (() => void) | undefined
  const destroyed = new Promise<void>((resolve, reject) => {
    onAbort = () => {
      try {
        destroy()
        resolve()
      } catch (error) {
        reject(error)
      }
    }
  })
  signal.addEventListener('abort', onAbort!, { once: true })
  try {
    const closed = close()
    if (signal.aborted) {
      onAbort!()
    }
    // Whichever is later is still handled by the race, so it's never an unhandled rejection
    await Promise.race([destroyed, closed])
  } finally {
    signal.removeEventListener('abort', onAbort!)
  }
}
