import { Milliseconds } from '@node-ts/bus-core'

/**
 * Waits for a promise, but no longer than `timeoutMs`. Unlike a race with `sleep()`, it leaves no timer behind, which would
 * keep the process running.
 */
export const settleWithin = async (
  promise: Promise<unknown>,
  timeoutMs: Milliseconds
): Promise<void> => {
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([
      promise,
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}
