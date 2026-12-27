/**
 * What `settleWithin` found: the value, if the work finished in time
 */
export type SettledWithin<T> = { inTime: true; value: T } | { inTime: false }

/**
 * Starts something and waits for it for a limited time. It isn't cancelled when the time is up, so keep hold of its
 * promise to know how it ends. If it fails after that, the rejection counts as handled.
 * @param start starts the work
 * @param timeoutMs how long to wait
 * @returns the value, or `inTime: false` if it took too long
 * @throws the error of the work if it failed in time
 */
export const settleWithin = async <T>(
  start: () => Promise<T>,
  timeoutMs: number
): Promise<SettledWithin<T>> => {
  let timeout: NodeJS.Timeout | undefined
  const timedOut = new Promise<SettledWithin<T>>(resolve => {
    timeout = setTimeout(() => resolve({ inTime: false }), timeoutMs)
  })
  try {
    return await Promise.race([
      start().then((value): SettledWithin<T> => ({ inTime: true, value })),
      timedOut
    ])
  } finally {
    clearTimeout(timeout)
  }
}
