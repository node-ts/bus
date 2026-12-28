import { Logger, Milliseconds, serializeError } from '@node-ts/bus-core'
import { AzureServiceBusOperationTimedOut } from './error'

/**
 * The longest to wait for each call that settles a message or stops receiving. The client's own timeouts and retries
 * add up to over 5 minutes, which would hold up a worker, and stopping, while the connection is down.
 */
export const OPERATION_TIMEOUT_MS: Milliseconds = 10 * 1000

/**
 * Runs an operation for up to a time limit. One that takes longer is aborted if it supports it, and its outcome is
 * ignored.
 * @param operation what the operation does, for the error, such as `complete the message`
 * @param timeoutMs how long to wait for it, in milliseconds, or undefined to wait until the transport is closed
 * @param closed aborted once the transport's time to close is up, which ends the operation too
 * @param run starts the operation, with a signal that's aborted when it's ended
 * @throws AzureServiceBusOperationTimedOut if it takes longer
 * @throws AzureServiceBusTransportDisposed if the transport is closed first
 */
export const withTimeLimit = async <TResult>(
  operation: string,
  timeoutMs: Milliseconds | undefined,
  closed: AbortSignal,
  run: (abortSignal: AbortSignal) => Promise<TResult>
): Promise<TResult> => {
  const abortController = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let onClosed: () => void = () => undefined
  const ended = new Promise<never>((_, reject) => {
    const end = (error: Error) => {
      reject(error)
      abortController.abort()
    }
    if (timeoutMs !== undefined) {
      timer = setTimeout(
        () => end(new AzureServiceBusOperationTimedOut(operation, timeoutMs)),
        timeoutMs
      )
    }
    onClosed = () => end(closed.reason as Error)
    closed.addEventListener('abort', onClosed)
    if (closed.aborted) {
      onClosed()
    }
  })
  try {
    return await Promise.race([ended, run(abortController.signal)])
  } finally {
    clearTimeout(timer)
    closed.removeEventListener('abort', onClosed)
  }
}

/**
 * Closes something of the client's. The transport is shutting down, so a failure is only logged.
 */
export const closeWithinLimit = async (
  operation: string,
  closeable: { close(): Promise<void> } | undefined,
  logger: Logger,
  closed: AbortSignal
): Promise<void> => {
  try {
    await withTimeLimit(operation, OPERATION_TIMEOUT_MS, closed, async () =>
      closeable?.close()
    )
  } catch (error) {
    logger.warn("Couldn't shut down cleanly", {
      operation,
      error: serializeError(error)
    })
  }
}
