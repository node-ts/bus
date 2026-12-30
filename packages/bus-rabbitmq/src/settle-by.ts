/**
 * Waits for a promise until a deadline, and then stops waiting for it. Some of amqplib's requests are never answered,
 * such as closing a channel while the broker blocks the connection.
 * @param promise what to wait for
 * @param deadline when to stop waiting, as a timestamp in milliseconds
 * @param signal aborted once nobody waits for this any more, so that it doesn't keep the process running until then
 */
export const settleBy = async (
  promise: Promise<unknown>,
  deadline: number,
  signal?: AbortSignal
): Promise<void> => {
  let timeout: NodeJS.Timeout | undefined
  const release = () => timeout?.unref()
  const passed = new Promise<void>(resolve => {
    timeout = setTimeout(resolve, Math.max(0, deadline - Date.now()))
  })
  signal?.addEventListener('abort', release)
  if (signal?.aborted) {
    release()
  }
  try {
    await Promise.race([promise, passed])
  } finally {
    clearTimeout(timeout)
    signal?.removeEventListener('abort', release)
  }
}
