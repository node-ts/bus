import { OperationOptionsBase } from '@azure/service-bus'
import { Milliseconds } from '@node-ts/bus-core'

type AbortSignalLike = NonNullable<OperationOptionsBase['abortSignal']>
type AbortListener = Parameters<AbortSignalLike['addEventListener']>[1]

/**
 * Limits how long the client goes on trying to send a message that the bus sends again after its time limit. Without
 * it, the client tries for minutes, and also sends the message once the connection is back.
 *
 * What the client is told once the time is up depends on what it's doing:
 *
 * - Between attempts, the signal reads as aborted, so it starts no more.
 * - Waiting for the answer to a message it has written, it isn't told, so it goes on waiting. The bus deletes a stored
 *   message that was sent late, and would send it again if that answer was given up on.
 * - Waiting for the sender's link, which all sends to a queue or topic share, `abort` is emitted, so it gives up its
 *   turn to open the link. If it wasn't told, it would find the signal aborted when its turn came, and close the link
 *   that another send had opened by then, so messages already written to that link would be sent again.
 *
 * The client listens for `abort` once for the answer, but twice while it waits for the link: for the attempt, and inside
 * that for its turn. So a listener that's added while there's another is one waiting for the link.
 *
 * Once the transport is closed, `abort` is emitted whatever it's doing, since no answer can come any more.
 * @param timeoutMs the bus' time limit, or undefined for a message that nothing else sends, which has none
 * @param closed aborted once the transport is closed
 * @param send sends the message, with the `abortSignal` to give the client
 * @returns what `send` returns. It can settle after the limit.
 */
export const attemptsWithin = async <TResult>(
  timeoutMs: Milliseconds | undefined,
  closed: AbortSignal,
  send: (abortSignal: AbortSignalLike) => Promise<TResult>
): Promise<TResult> => {
  const listeners = new Set<AbortListener>()
  const waitingForLink = new Set<AbortListener>()
  let isAborted = closed.aborted
  const abortSignal: AbortSignalLike = {
    get aborted() {
      return isAborted
    },
    addEventListener: (_, listener) => {
      if (listeners.size) {
        waitingForLink.add(listener)
      }
      listeners.add(listener)
    },
    removeEventListener: (_, listener) => {
      listeners.delete(listener)
      waitingForLink.delete(listener)
    }
  }
  const abort = (told: Set<AbortListener>) => {
    isAborted = true
    ;[...told].forEach(listener =>
      listener.call(abortSignal, new Event('abort'))
    )
  }
  const onClosed = () => abort(listeners)
  closed.addEventListener('abort', onClosed)
  // Not read from the clock, or a send could get its turn after the limit, but before it's told to give it up
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => abort(waitingForLink), timeoutMs)
  try {
    return await send(abortSignal)
  } finally {
    clearTimeout(timer)
    closed.removeEventListener('abort', onClosed)
  }
}
