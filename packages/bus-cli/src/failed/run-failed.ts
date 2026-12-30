import type { BusInstance, ParkedOutgoingMessage } from '@node-ts/bus-core'
import { printFailure, runAndDispose } from '../bus-command'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import {
  ImportModule,
  importModule,
  loadBusConfiguration
} from '../provision/load-bus-configuration'
import {
  StoredFailedChangeReport,
  StoredFailedListReport,
  StoredFailedMessage
} from './failed-report'
import { FAILED_USAGE } from './failed-usage'
import {
  formatAfterChange,
  formatBeforeChange,
  formatListReport,
  toJson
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
const toReportMessage = (
  message: ParkedOutgoingMessage
): StoredFailedMessage => ({
  id: message.id,
  messageName: message.messageName,
  kind: message.kind,
  dueAt: message.dueAt.toISOString(),
  parkedAt: message.parkedAt.toISOString(),
  refusals: message.refusals,
  attempts: message.attempts,
  error: { name: message.error.name, message: message.error.message }
})

/**
 * Finds the messages the options select, up to the limit
 */
const find = async (
  bus: BusInstance,
  { ids, messageName, limit }: FailedOptions
): Promise<StoredFailedListReport> => {
  // One more, to know whether there are more
  const found = await bus.listParkedMessages({
    ids,
    messageName,
    limit: limit + 1
  })
  return {
    formatVersion: 1,
    source: 'stored',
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
  const reportOf = (changed: string[]): StoredFailedChangeReport => ({
    ...listed,
    action,
    dryRun,
    changed,
    notFound: (ids ?? foundIds).filter(
      id => !(dryRun ? foundIds : changed).includes(id)
    )
  })
  const before = formatBeforeChange(reportOf([]), modulePath)
  if (dryRun) {
    output.log(json ? toJson(reportOf([])) : before)
    return
  }
  let changed: string[] = []
  if (foundIds.length > 0) {
    // The JSON report on stdout stays parseable
    if (json) {
      output.error(before)
    } else {
      output.log(`${before}\n`)
    }
    changed = await (action === 'replay'
      ? bus.replayParkedMessages({ ids: foundIds })
      : bus.removeParkedMessages({ ids: foundIds }))
  }
  const after = reportOf(changed)
  output.log(json ? toJson(after) : formatAfterChange(after))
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
  const { action, modulePath, exportName, check, json } = options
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
        const report = await find(bus, options)
        output.log(json ? toJson(report) : formatListReport(report, modulePath))
        return check && report.messages.length > 0 ? FAILED_CHECK_FAILED : 0
      }
      await change(bus, action, options, output)
      return 0
    })
  } catch (error) {
    printFailure(`Could not ${action} parked messages`, error, output)
    return 1
  }
}
