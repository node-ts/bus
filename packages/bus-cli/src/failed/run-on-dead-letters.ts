import type { BusInstance, DeadLetter } from '@node-ts/bus-core'
import { printFailure } from '../bus-command'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import {
  DeadLetterChangeReport,
  DeadLetterListReport,
  DeadLetterMessage
} from './dead-letter-report'
import { FAILED_CHECK_FAILED } from './failed-check-failed'
import {
  formatAfterDeadLetterChange,
  formatBeforeDeadLetterChange,
  formatDeadLetterList
} from './format-dead-letter-report'
import { printable, toJson } from './format-failed-report'
import { FailedOptions } from './parse-failed-options'

/**
 * What `DeadLettersIncomplete` of bus-core says. The module may use another copy of bus-core, so it isn't an instance of
 * this one's.
 */
interface Incomplete extends Error {
  changed: string[]
  inDoubt: string | undefined
}

const isIncomplete = (error: unknown): error is Incomplete =>
  error instanceof Error && Array.isArray((error as Incomplete).changed)

/**
 * Only takes the fields that are reported, so nothing else that's on a dead letter is printed
 */
const toReportMessage = (
  { id, messageId, messageName, failedAt, failedAttempts, error }: DeadLetter,
  withErrorText: boolean
): DeadLetterMessage => ({
  id,
  messageId,
  messageName,
  failedAt: failedAt?.toISOString(),
  failedAttempts,
  error: error && {
    name: error.name,
    ...(withErrorText ? { message: error.message } : {})
  }
})

/**
 * Finds the dead letters the options select, up to the limit
 */
const find = async (
  bus: BusInstance,
  {
    ids,
    messageName,
    failedAfter,
    failedBefore,
    limit,
    json,
    errors
  }: FailedOptions,
  signal: AbortSignal
): Promise<DeadLetterListReport> => {
  const { endpoint, deadLetters, more, incomplete, others } =
    await bus.listDeadLetters({
      ids,
      messageName,
      failedAfter,
      failedBefore,
      limit,
      signal
    })
  return {
    formatVersion: 1,
    source: 'dead-letters',
    endpoint,
    messages: deadLetters.map(deadLetter =>
      toReportMessage(deadLetter, errors || !json)
    ),
    more,
    incomplete,
    others: others.map(({ kind, endpoint: other, count }) => ({
      kind,
      endpoint: other,
      count
    }))
  }
}

/**
 * The ids of the dead letters that something given with `--id` stands for, which is an id or a `messageId`
 */
const matchesOf = (messages: DeadLetterMessage[], given: string): string[] => [
  ...new Set(
    messages
      .filter(({ id, messageId }) => id === given || messageId === given)
      .map(({ id }) => id)
  )
]

/**
 * Prints the dead letters, then replays or removes exactly those, unless it's a dry run
 */
const change = async (
  bus: BusInstance,
  action: 'replay' | 'remove',
  options: FailedOptions,
  output: CommandOutput,
  signal: AbortSignal
): Promise<number> => {
  const { ids, json, dryRun } = options
  const listed = await find(
    bus,
    // All that match an id, to tell when one is the messageId of several
    { ...options, limit: ids ? Number.MAX_SAFE_INTEGER : options.limit },
    signal
  )
  const { messages } = listed
  for (const given of ids ?? []) {
    const matches = matchesOf(messages, given)
    if (matches.length > 1) {
      output.error(
        `Nothing was changed: ${matches.length} dead letters have the messageId ${printable(given)}. Pass the id of those you want to ${action}: ${matches.map(printable).join(', ')}`
      )
      return 1
    }
  }
  const foundIds = [...new Set(messages.map(({ id }) => id))]
  const missing = (ids ?? []).filter(id => !matchesOf(messages, id).length)
  const reportOf = (
    result: Partial<DeadLetterChangeReport>
  ): DeadLetterChangeReport => ({
    ...listed,
    action,
    dryRun,
    changed: [],
    notFound: missing,
    ...result
  })

  // The JSON report on stdout stays parseable
  const print = (text: string) => (json ? output.error(text) : output.log(text))
  const before = formatBeforeDeadLetterChange(reportOf({}))
  if (dryRun) {
    output.log(json ? toJson(reportOf({})) : before)
    return 0
  }
  if (!foundIds.length) {
    const nothing = reportOf({})
    output.log(json ? toJson(nothing) : formatAfterDeadLetterChange(nothing))
    return 0
  }
  print(`${before}\n`)

  const select = {
    ids: foundIds,
    signal,
    // Printed before it's changed, so that if this is killed, the last one printed is the only one that can be in doubt. The
    // broker may give them in another order than they were listed in.
    onChanging: (id: string) =>
      print(
        `${action === 'replay' ? 'Replaying' : 'Removing'} ${printable(id)}`
      )
  }
  let report: DeadLetterChangeReport
  let failure: unknown
  try {
    const changed = await (action === 'replay'
      ? bus.replayDeadLetters(select)
      : bus.removeDeadLetters(select))
    report = reportOf({
      changed,
      notFound: signal.aborted
        ? missing
        : [...missing, ...foundIds.filter(id => !changed.includes(id))]
    })
  } catch (error) {
    if (!isIncomplete(error)) {
      throw error
    }
    failure = error
    report = reportOf({ changed: error.changed, inDoubt: error.inDoubt })
  }
  print('')
  output.log(json ? toJson(report) : formatAfterDeadLetterChange(report))
  if (failure) {
    printFailure(`Could not ${action} every dead letter`, failure, output)
    return 1
  }
  return signal.aborted && report.changed.length < foundIds.length ? 1 : 0
}

/**
 * Has the first Ctrl+C stop after the dead letter in hand, and put back the rest. The next one ends the process as usual.
 */
const stopOnInterrupt = async (
  output: CommandOutput,
  work: (signal: AbortSignal) => Promise<number>
): Promise<number> => {
  const stopping = new AbortController()
  const removeListeners = () => {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
  const stop = () => {
    removeListeners()
    output.error('Stopping, and putting back the other dead letters.')
    stopping.abort()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    return await work(stopping.signal)
  } catch (error) {
    if (stopping.signal.aborted && error === stopping.signal.reason) {
      return 1
    }
    throw error
  } finally {
    removeListeners()
  }
}

/**
 * Runs `bus failed --source dead-letters` on a bus
 * @returns the process exit code
 */
export const runOnDeadLetters = async (
  bus: BusInstance,
  options: FailedOptions,
  output: CommandOutput
): Promise<number> => {
  const { action, modulePath, check, json, errors } = options
  if (typeof bus.listDeadLetters !== 'function') {
    output.error(
      `The bus in ${modulePath} can't list dead letters. Upgrade @node-ts/bus-core to a version with bus.listDeadLetters().`
    )
    return 1
  }
  return stopOnInterrupt(output, async signal => {
    if (action !== 'list') {
      return change(bus, action, options, output, signal)
    }
    const report = await find(bus, options, signal)
    output.log(json ? toJson(report) : formatDeadLetterList(report))
    if (json && !errors && report.messages.length) {
      output.error(
        'The text of errors is left out, since it can quote what is in a message. Pass --errors to have it.'
      )
    }
    if (!check) {
      return 0
    }
    // Finding none says nothing if someone else may hold them
    return report.messages.length ? FAILED_CHECK_FAILED : +report.incomplete
  })
}
