import type { BusInstance, ParkedOutgoingMessage } from '@node-ts/bus-core'
import { printFailure, runAndDispose } from '../bus-command'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import {
  ImportModule,
  importModule,
  loadBusConfiguration
} from '../provision/load-bus-configuration'
import {
  FailedChangeReport,
  FailedListReport,
  FailedReportMessage
} from './failed-report'
import { FAILED_USAGE } from './failed-usage'
import {
  formatAfterChange,
  formatBeforeChange,
  formatListReport
} from './format-failed-report'
import {
  FailedOptions,
  FailedOptionsInvalid,
  parseFailedOptions
} from './parse-failed-options'

/**
 * The exit code of `bus failed list --check` when it finds any message
 */
export const FAILED_CHECK_FAILED = 3

/**
 * Only takes the fields that are reported, so nothing else a persistence returns is printed
 */
const toReportMessage = ({
  id,
  messageName,
  kind,
  dueAt,
  parkedAt,
  refusals,
  attempts,
  error
}: ParkedOutgoingMessage): FailedReportMessage => ({
  id,
  messageName,
  kind,
  dueAt: dueAt.toISOString(),
  parkedAt: parkedAt.toISOString(),
  refusals,
  attempts,
  error: { name: error.name, message: error.message }
})

/**
 * Finds the messages the options select, up to the limit
 */
const find = async (
  bus: BusInstance,
  { source, ids, messageName, limit }: FailedOptions
): Promise<FailedListReport> => {
  // One more, to know whether there are more
  const found = await bus.listParkedMessages({
    ids,
    messageName,
    limit: limit + 1
  })
  return {
    formatVersion: 1,
    source,
    messages: found.slice(0, limit).map(toReportMessage),
    more: found.length > limit
  }
}

/**
 * Prints the messages, then replays or removes exactly those, unless it's a dry run
 */
const change = async (
  bus: BusInstance,
  action: 'replay' | 'remove',
  options: FailedOptions,
  output: CommandOutput
): Promise<void> => {
  const { ids, json, dryRun, modulePath } = options
  const listed = await find(bus, {
    ...options,
    limit: ids?.length ?? options.limit
  })
  const foundIds = listed.messages.map(({ id }) => id)
  const requested = ids ?? foundIds
  const withChanged = (changed: string[]): FailedChangeReport => ({
    ...listed,
    action,
    dryRun,
    changed,
    notFound: requested.filter(
      id => !(dryRun ? foundIds : changed).includes(id)
    )
  })
  const print = (report: FailedChangeReport, format: () => string) =>
    output.log(json ? JSON.stringify(report, undefined, 2) : format())

  const before = withChanged([])
  if (dryRun) {
    print(before, () => formatBeforeChange(before, modulePath))
    return
  }
  let changed: string[] = []
  if (foundIds.length > 0) {
    const text = formatBeforeChange(before, modulePath)
    // The JSON report on stdout stays parseable
    if (json) {
      output.error(text)
    } else {
      output.log(`${text}\n`)
    }
    changed = await (action === 'replay'
      ? bus.replayParkedMessages({ ids: foundIds })
      : bus.removeParkedMessages({ ids: foundIds }))
  }
  const after = withChanged(changed)
  print(after, () => formatAfterChange(after))
}

/**
 * Lists the messages
 * @returns whether it found any
 */
const list = async (
  bus: BusInstance,
  options: FailedOptions,
  output: CommandOutput
): Promise<boolean> => {
  const report = await find(bus, options)
  output.log(
    options.json
      ? JSON.stringify(report, undefined, 2)
      : formatListReport(report, options.modulePath)
  )
  return report.messages.length > 0
}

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
  const { action, modulePath, exportName, check } = options
  try {
    const loaded = await loadBusConfiguration(modulePath, exportName, cwd, load)
    const bus = 'build' in loaded ? loaded.build() : loaded
    return await runAndDispose(bus, output, async () => {
      if (typeof bus.listParkedMessages !== 'function') {
        output.error(
          `The bus in ${modulePath} can't list parked messages. Upgrade @node-ts/bus-core to a version with bus.listParkedMessages().`
        )
        return 1
      }
      if (action === 'list') {
        const hasFound = await list(bus, options, output)
        return check && hasFound ? FAILED_CHECK_FAILED : 0
      }
      await change(bus, action, options, output)
      return 0
    })
  } catch (error) {
    printFailure(`Could not ${action} parked messages`, error, output)
    return 1
  }
}
