import { printFailure, runAndDispose } from '../bus-command'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import {
  ImportModule,
  importModule,
  loadBusConfiguration
} from '../provision/load-bus-configuration'
import { FAILED_USAGE } from './failed-usage'
import {
  FailedOptions,
  FailedOptionsInvalid,
  parseFailedOptions
} from './parse-failed-options'
import { runOnDeadLetters } from './run-on-dead-letters'
import { runOnParkedMessages } from './run-on-parked-messages'

/**
 * Runs `bus failed`
 * @param args the arguments after the command name
 * @param output where to write messages
 * @param cwd the directory the module path is resolved against
 * @param load how to import the module
 * @returns the process exit code
 */
export const runFailed = async (
  args: string[],
  output: CommandOutput,
  cwd: string = process.cwd(),
  load: ImportModule = importModule
): Promise<number> => {
  let options: FailedOptions | undefined
  try {
    options = parseFailedOptions(args)
  } catch (error) {
    if (!(error instanceof FailedOptionsInvalid)) {
      throw error
    }
    output.error(`${error.problem}\n\n${FAILED_USAGE}`)
    return 2
  }
  if (!options) {
    output.log(FAILED_USAGE)
    return 0
  }
  const { action, source, modulePath, exportName } = options
  const isStored = source === 'stored'
  try {
    const loaded = await loadBusConfiguration(modulePath, exportName, cwd, load)
    const bus = 'build' in loaded ? loaded.build() : loaded
    return await runAndDispose(bus, output, async () =>
      (isStored ? runOnParkedMessages : runOnDeadLetters)(bus, options, output)
    )
  } catch (error) {
    printFailure(
      `Could not ${action} ${isStored ? 'parked messages' : 'dead letters'}`,
      error,
      output
    )
    return 1
  }
}
