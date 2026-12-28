/**
 * Waits for a promise until a deadline, and then stops waiting for it. Some of amqplib's requests are never answered,
 * such as closing a channel while the broker blocks the connection.
 * @param promise what to wait for
 * @param deadline when to stop waiting, as a timestamp in milliseconds
 */
export const settleBy = async (
  promise: Promise<unknown>,
  deadline: number
): Promise<void> => {
  let timeout: NodeJS.Timeout | undefined
  const passed = new Promise<void>(resolve => {
    timeout = setTimeout(resolve, Math.max(0, deadline - Date.now()))
  })
  try {
    await Promise.race([promise, passed])
  } finally {
    clearTimeout(timeout)
  }
}
