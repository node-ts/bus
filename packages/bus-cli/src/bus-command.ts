import type { BusInstance } from '@node-ts/bus-core'
import { CommandOutput } from './generate-message-types/run-generate-message-types'
import {
  BusConfigurationModuleNotLoaded,
  BusConfigurationNotExported
} from './provision/error'

/**
 * Describes an error for a command's output
 */
export const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * Runs a command's work on a bus, then disposes the bus whether that succeeded or not. A failure to dispose it is only
 * reported as a warning, so it neither fails work that succeeded nor hides why it failed.
 */
export const runAndDispose = async <TResult>(
  bus: BusInstance,
  output: CommandOutput,
  work: () => Promise<TResult>
): Promise<TResult> => {
  try {
    return await work()
  } finally {
    try {
      await bus.dispose()
    } catch (disposeError) {
      output.error(
        `Warning: the bus could not be disposed: ${describeError(disposeError)}`
      )
    }
  }
}

/**
 * Prints why a command failed, with the error's help if it has any
 * @param failure what failed, such as `Pruning failed`
 */
export const printFailure = (
  failure: string,
  error: unknown,
  output: CommandOutput
): void => {
  if (
    error instanceof BusConfigurationModuleNotLoaded ||
    error instanceof BusConfigurationNotExported
  ) {
    output.error(`${error.message}\n\n${error.help}`)
    return
  }
  const help = (error as { help?: unknown } | undefined)?.help
  output.error(
    `${failure}: ${describeError(error)}${typeof help === 'string' ? `\n\n${help}` : ''}`
  )
}
