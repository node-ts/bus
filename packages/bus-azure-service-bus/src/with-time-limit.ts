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
 * @param timeoutMs how long to wait for it, in milliseconds
 * @param run starts the operation, with a signal that's aborted at the limit
 * @throws AzureServiceBusOperationTimedOut if it takes longer
 */
export const withTimeLimit = async <TResult>(
  operation: string,
  timeoutMs: Milliseconds,
  run: (abortSignal: AbortSignal) => Promise<TResult>
): Promise<TResult> => {
  const abortController = new AbortController()
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new AzureServiceBusOperationTimedOut(operation, timeoutMs))
      abortController.abort()
    }, timeoutMs)
  })
  try {
    return await Promise.race([run(abortController.signal), timeout])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Closes something of the client's. The transport is shutting down, so a failure is only logged.
 */
export const closeWithinLimit = async (
  operation: string,
  closeable: { close(): Promise<void> } | undefined,
  logger: Logger
): Promise<void> => {
  try {
    await withTimeLimit(operation, OPERATION_TIMEOUT_MS, async () =>
      closeable?.close()
    )
  } catch (error) {
    logger.warn("Couldn't shut down cleanly", {
      operation,
      error: serializeError(error)
    })
  }
}
