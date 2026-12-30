import { parseArgs } from 'node:util'

const DEFAULT_LIMIT = 100

export type FailedSource = 'stored' | 'dead-letters'

/**
 * The most messages the bus replays or removes at once
 */
const MAX_CHANGED: Record<FailedSource, number> = {
  stored: 100,
  'dead-letters': 1_000
}

const COMMON_OPTIONS = {
  source: { type: 'string' },
  export: { type: 'string', default: 'default' },
  id: { type: 'string', multiple: true },
  json: { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false }
} as const

const SELECT_OPTIONS = {
  name: { type: 'string' },
  limit: { type: 'string' }
} as const

const TIME_OPTIONS = {
  'failed-after': { type: 'string' },
  'failed-before': { type: 'string' }
} as const

const CHECK = { check: { type: 'boolean', default: false } } as const
const DRY_RUN = { 'dry-run': { type: 'boolean', default: false } } as const
const ALL = { all: { type: 'boolean', default: false } } as const
const ERRORS = { errors: { type: 'boolean', default: false } } as const

/**
 * What each action takes on each source, so that one it doesn't take is refused rather than ignored
 */
const OPTIONS = {
  stored: {
    list: { ...COMMON_OPTIONS, ...SELECT_OPTIONS, ...CHECK },
    replay: { ...COMMON_OPTIONS, ...SELECT_OPTIONS, ...DRY_RUN, ...ALL },
    remove: { ...COMMON_OPTIONS, ...DRY_RUN }
  },
  'dead-letters': {
    list: {
      ...COMMON_OPTIONS,
      ...SELECT_OPTIONS,
      ...TIME_OPTIONS,
      ...CHECK,
      ...ERRORS
    },
    replay: {
      ...COMMON_OPTIONS,
      ...SELECT_OPTIONS,
      ...TIME_OPTIONS,
      ...DRY_RUN,
      ...ALL,
      ...ERRORS
    },
    remove: { ...COMMON_OPTIONS, ...DRY_RUN, ...ERRORS }
  }
} as const

export type FailedAction = keyof (typeof OPTIONS)[FailedSource]

/**
 * What `bus failed` was asked to do
 */
export interface FailedOptions {
  action: FailedAction
  source: FailedSource
  modulePath: string
  exportName: string
  /**
   * The ids given with `--id`, each once, or `undefined` if there are none
   */
  ids: string[] | undefined
  messageName: string | undefined
  failedAfter: Date | undefined
  failedBefore: Date | undefined
  limit: number
  json: boolean
  check: boolean
  dryRun: boolean
  /**
   * Whether the JSON has the text of errors
   */
  errors: boolean
}

/**
 * Thrown for arguments the command can't use, with what to print above its usage
 */
export class FailedOptionsInvalid extends Error {
  constructor(readonly problem: string) {
    super(problem)
    Object.setPrototypeOf(this, new.target.prototype)
  }
}

const isAction = (value: string | undefined): value is FailedAction =>
  value !== undefined && Object.hasOwn(OPTIONS.stored, value)

/**
 * Finds the source before the other options are parsed, since it decides which those are
 */
const findSource = (args: string[]): FailedSource | undefined => {
  const { source } = parseArgs({
    args,
    options: { source: { type: 'string' } },
    allowPositionals: true,
    strict: false
  }).values
  return typeof source === 'string' && Object.hasOwn(OPTIONS, source)
    ? (source as FailedSource)
    : undefined
}

/**
 * A date, which starts at midnight UTC, or a time with its zone, since the time on the operator's computer may be another
 * than the one in a log
 */
const TIME =
  /^(\d{4}-\d{2}-\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/

const parseTime = (
  option: string,
  time: string | undefined
): Date | undefined => {
  if (time === undefined) {
    return undefined
  }
  const [, day] = TIME.exec(time) ?? []
  const date = new Date(day === undefined ? NaN : time)
  if (
    Number.isNaN(date.getTime()) ||
    // JavaScript takes 31 February as 3 March
    !new Date(day).toISOString().startsWith(day)
  ) {
    throw new FailedOptionsInvalid(
      `${option} takes a date, such as 2026-01-31, or a time with its zone, such as 2026-01-31T09:30:00Z`
    )
  }
  return date
}

const parseLimit = (limit: string | undefined): number => {
  if (limit === undefined) {
    return DEFAULT_LIMIT
  }
  if (!/^[1-9][0-9]{0,8}$/.test(limit)) {
    throw new FailedOptionsInvalid('--limit takes a whole number of 1 or more')
  }
  return Number(limit)
}

/**
 * Parses the arguments of `bus failed`
 * @param args the arguments after `failed`
 * @returns what to do, or `undefined` if help was asked for
 * @throws FailedOptionsInvalid if they can't be used
 */
export const parseFailedOptions = (
  args: string[]
): FailedOptions | undefined => {
  const [action, ...rest] = args
  if (action === '--help' || action === '-h') {
    return undefined
  }
  if (!isAction(action)) {
    throw new FailedOptionsInvalid(
      `Pass what to do first: ${Object.keys(OPTIONS.stored).join(', ')}`
    )
  }
  const source = findSource(rest)
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      options: OPTIONS[source ?? 'stored'][action],
      allowPositionals: true,
      strict: true
    })
  } catch (error) {
    throw new FailedOptionsInvalid((error as Error).message)
  }
  const { positionals } = parsed
  // Those the action doesn't take are never set
  const values = parsed.values as {
    [name: string]: string | string[] | boolean | undefined
  }
  if (values.help) {
    return undefined
  }
  if (positionals.length !== 1) {
    throw new FailedOptionsInvalid(
      positionals.length
        ? 'Pass only one module'
        : 'Pass the module that exports the bus configuration'
    )
  }
  if (!source) {
    throw new FailedOptionsInvalid(
      'Pass where the messages are with --source: stored or dead-letters'
    )
  }
  const givenIds = values.id as string[] | undefined
  const ids = givenIds && [...new Set(givenIds)]
  const messageName = values.name as string | undefined
  const limit = parseLimit(values.limit as string | undefined)
  const failedAfter = parseTime(
    '--failed-after',
    values['failed-after'] as string | undefined
  )
  const failedBefore = parseTime(
    '--failed-before',
    values['failed-before'] as string | undefined
  )
  if (action === 'remove' && !ids) {
    throw new FailedOptionsInvalid('Pass the messages to remove with --id')
  }
  if (action === 'replay') {
    // An empty name counts too, so that --all with a name from a variable that isn't set is refused
    const hasFilter = [messageName, failedAfter, failedBefore].some(
      filter => filter !== undefined
    )
    if ([ids, hasFilter, values.all].filter(Boolean).length !== 1) {
      throw new FailedOptionsInvalid(
        source === 'stored'
          ? 'Pass the messages to replay with one of --id, --name and --all'
          : 'Pass the messages to replay with --id, with --all, or with any of --name, --failed-after and --failed-before'
      )
    }
    if (ids && values.limit !== undefined) {
      throw new FailedOptionsInvalid(
        "--limit can't be used with --id, which replays each message it's given"
      )
    }
  }
  const maxChanged = MAX_CHANGED[source]
  if (action !== 'list' && Math.max(limit, ids?.length ?? 0) > maxChanged) {
    throw new FailedOptionsInvalid(
      `Pass ${maxChanged} messages at most to ${action}${action === 'replay' ? `, and check that they're ${source === 'stored' ? 'sent' : 'handled'} before you replay more` : ''}`
    )
  }
  return {
    action,
    source,
    modulePath: positionals[0],
    exportName: values.export as string,
    ids,
    messageName,
    failedAfter,
    failedBefore,
    limit,
    json: !!values.json,
    check: !!values.check,
    dryRun: !!values['dry-run'],
    errors: !!values.errors
  }
}
