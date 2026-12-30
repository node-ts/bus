import { parseArgs } from 'node:util'

const DEFAULT_LIMIT = 100

/**
 * The most messages the bus replays or removes at once
 */
const MAX_CHANGED = 100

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

const DRY_RUN = { 'dry-run': { type: 'boolean', default: false } } as const

/**
 * What each action takes, so that one it doesn't take is refused rather than ignored
 */
const OPTIONS = {
  list: {
    ...COMMON_OPTIONS,
    ...SELECT_OPTIONS,
    check: { type: 'boolean', default: false }
  },
  replay: {
    ...COMMON_OPTIONS,
    ...SELECT_OPTIONS,
    ...DRY_RUN,
    all: { type: 'boolean', default: false }
  },
  remove: { ...COMMON_OPTIONS, ...DRY_RUN }
} as const

export type FailedAction = keyof typeof OPTIONS

/**
 * What `bus failed` was asked to do
 */
export interface FailedOptions {
  action: FailedAction
  modulePath: string
  exportName: string
  /**
   * The ids given with `--id`, each once, or `undefined` if there are none
   */
  ids: string[] | undefined
  messageName: string | undefined
  limit: number
  json: boolean
  check: boolean
  dryRun: boolean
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
  value !== undefined && Object.hasOwn(OPTIONS, value)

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
      `Pass what to do first: ${Object.keys(OPTIONS).join(', ')}`
    )
  }
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      options: OPTIONS[action],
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
  if (values.source !== 'stored') {
    throw new FailedOptionsInvalid(
      'Pass where the messages are with --source: stored'
    )
  }
  const givenIds = values.id as string[] | undefined
  const ids = givenIds && [...new Set(givenIds)]
  const messageName = values.name as string | undefined
  const limit = parseLimit(values.limit as string | undefined)
  if (action === 'remove' && !ids) {
    throw new FailedOptionsInvalid('Pass the messages to remove with --id')
  }
  if (action === 'replay') {
    const selections = [ids, messageName, values.all || undefined].filter(
      selection => selection !== undefined
    )
    if (selections.length !== 1) {
      throw new FailedOptionsInvalid(
        'Pass the messages to replay with one of --id, --name and --all'
      )
    }
    if (ids && values.limit !== undefined) {
      throw new FailedOptionsInvalid(
        "--limit can't be used with --id, which replays each message it's given"
      )
    }
  }
  if (action !== 'list' && Math.max(limit, ids?.length ?? 0) > MAX_CHANGED) {
    throw new FailedOptionsInvalid(
      `Pass ${MAX_CHANGED} messages at most to ${action}${action === 'replay' ? ", and check that they're sent before you replay more" : ''}`
    )
  }
  return {
    action,
    modulePath: positionals[0],
    exportName: values.export as string,
    ids,
    messageName,
    limit,
    json: !!values.json,
    check: !!values.check,
    dryRun: !!values['dry-run']
  }
}
