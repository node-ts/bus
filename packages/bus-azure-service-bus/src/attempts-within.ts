import { OperationOptionsBase } from '@azure/service-bus'
import { Milliseconds } from '@node-ts/bus-core'
import { withTimeLimit } from './with-time-limit'

type AbortSignalLike = NonNullable<OperationOptionsBase['abortSignal']>

/**
 * Limits how long the client goes on trying to send a message that the bus sends again after its time limit. Without
 * it, the client tries for minutes, and also sends the message once the connection is back.
 *
 * All sends share the connection and the link to a topic or queue, so giving up on opening those breaks them for the
 * others. They're opened first, which goes on after the limit, but the message is then not sent.
 *
 * Once the time is up, the signal that `send` is given reads as aborted, so the client starts no more attempts. It
 * doesn't emit `abort`, so the client still waits for the answer to a message it has written. The bus deletes a stored
 * message that was sent late, and would send it again if that answer was given up on.
 * @param timeoutMs the bus' time limit, or undefined for a message that nothing else sends, which has none
 * @param closed aborted once the transport is closed, which ends both steps
 * @param open opens what the message is sent through
 * @param send sends the message, with the `abortSignal` to give the client
 * @returns what `send` returns. It can settle after the limit.
 * @throws AzureServiceBusOperationTimedOut if it isn't open within the limit
 * @throws AzureServiceBusTransportDisposed if the transport is closed first
 */
export const attemptsWithin = async <TResult>(
  timeoutMs: Milliseconds | undefined,
  closed: AbortSignal,
  open: () => Promise<unknown>,
  send: (abortSignal: AbortSignalLike) => Promise<TResult>
): Promise<TResult> => {
  let isOutOfTime = false
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          isOutOfTime = true
        }, timeoutMs)
  try {
    await withTimeLimit('open the link', timeoutMs, closed, open)
    return await withTimeLimit(
      'send the message',
      undefined,
      closed,
      async signal =>
        send({
          get aborted() {
            return isOutOfTime || signal.aborted
          },
          addEventListener: (type, listener) =>
            signal.addEventListener(type, listener),
          removeEventListener: (type, listener) =>
            signal.removeEventListener(type, listener)
        })
    )
  } finally {
    clearTimeout(timer)
  }
}
