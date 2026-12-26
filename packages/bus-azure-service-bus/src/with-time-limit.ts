import { Milliseconds } from '@node-ts/bus-core'
import { AzureServiceBusOperationTimedOut } from './error'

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
