import { OperationOptionsBase } from '@azure/service-bus'
import { Milliseconds } from '@node-ts/bus-core'

/**
 * Limits how long the client goes on trying to send a message that the bus sends again after its time limit. Without
 * it, the client tries for minutes, and also sends the message once the connection is back.
 *
 * It reads as aborted once the time is up, which the client checks before each attempt, but never emits `abort`. So the
 * client starts no more attempts, but still waits for the answer to one it has already written to the connection. The
 * bus deletes a stored message that was sent late, and would send it again if that answer was given up on.
 * @param timeoutMs the bus' time limit, or undefined for a message that nothing else sends, which has none
 * @returns the `abortSignal` to send the message with
 */
export const attemptsWithin = (
  timeoutMs: Milliseconds | undefined
): OperationOptionsBase['abortSignal'] => {
  if (timeoutMs === undefined) {
    return undefined
  }
  const endsAt = performance.now() + timeoutMs
  return {
    get aborted() {
      return performance.now() >= endsAt
    },
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  }
}
