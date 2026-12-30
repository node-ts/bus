import type { BusInstance } from '@node-ts/bus-core'
import { parseArgs } from 'node:util'
import { printFailure, runAndDispose } from '../bus-command'
import { CommandOutput } from '../generate-message-types/run-generate-message-types'
import { formatProvisionReport } from './format-provision-report'
import {
  ImportModule,
  importModule,
  loadBusConfiguration
} from './load-bus-configuration'
import { ProvisionReport } from './provision-report'
import {
  checkSentMessages,
  describeUnknownMessages,
  SentMessageCheck
} from './sent-messages'

export const PROVISION_USAGE = `Usage: bus provision <module> [options]

Builds the bus a module exports and creates everything it needs on its transport and persistence, such as
queues, topics, subscriptions, exchanges, tables and indexes. It's idempotent, so run it on every deploy, with
deploy credentials, before the service starts. It never initializes or starts the bus.

The module's default export, or the one named by --export, is a bus configuration (Bus.configure()...,
not built), or a function, sync or async, that returns one. It can also be a bus that's built but not
initialized, or a function that returns one, such as createBusForProvisioning() from @node-ts/bus-nestjs. It's loaded with import(), so it can be JavaScript,
or TypeScript that Node can run by stripping its types.

On a transport with a topic or exchange for each message, it also reads the module's TypeScript source, if it's there,
and warns about messages that the code sends but the bus wasn't told about with withSentMessages().

Options:
      --export <name>  The export to use (default: default)
      --strict         Fail with exit code 3, and provision nothing, if the code sends a message the bus wasn't told
                       about, or with 1 if that couldn't be checked, such as without the source. Use it in CI, with --dry-run
      --source <path>  The module's TypeScript source, if it can't be found from its tsconfig.json or source map
      --dry-run        Print what would be provisioned, without connecting to anything or changing anything
      --permissions    Also print the permissions each adapter needs at runtime, such as an IAM policy
      --json           Print a JSON report (see https://node-ts.github.io/bus/guide/provisioning)
  -h, --help           Show this help`

const parseOptions = (args: string[]) =>
  parseArgs({
    args,
    options: {
      export: { type: 'string', default: 'default' },
      'dry-run': { type: 'boolean', default: false },
      permissions: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      strict: { type: 'boolean', default: false },
      source: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false }
    },
    allowPositionals: true,
    strict: true
  })

/**
 * The exit code of `--strict` when the bus sends messages it wasn't told about, as `bus prune --check` has one of its own
 */
const UNKNOWN_MESSAGES_EXIT_CODE = 3

/**
 * Prints what the check of the messages the bus sends found
 * @returns the exit code to stop with, before anything is provisioned, or `undefined` to go on
 */
const reportSentMessages = (
  check: SentMessageCheck,
  strict: boolean,
  output: CommandOutput
): number | undefined => {
  if ('unknown' in check) {
    if (!check.unknown.length) {
      return undefined
    }
    const description = describeUnknownMessages(check.unknown)
    output.error(
      strict
        ? `Nothing was provisioned. ${description}`
        : `Warning: ${description}`
    )
    return strict ? UNKNOWN_MESSAGES_EXIT_CODE : undefined
  }
  const { notChecked, hasFailed } = check
  if (strict) {
    output.error(
      `Nothing was provisioned, because --strict couldn't check the messages the bus sends: ${notChecked}`
    )
    return 1
  }
  if (hasFailed) {
    output.error(
      `Warning: the messages the bus sends couldn't be checked: ${notChecked}`
    )
  }
  return undefined
}

/**
 * Runs `bus provision`
 * @param args the arguments after the command name
 * @param output where to write messages
 * @param cwd the directory the module path is resolved against
 * @param load how to import the module
 * @returns the process exit code
 */
export const runProvision = async (
  args: string[],
  output: CommandOutput,
  cwd: string = process.cwd(),
  load: ImportModule = importModule
): Promise<number> => {
  let parsed: ReturnType<typeof parseOptions>
  try {
    parsed = parseOptions(args)
  } catch (error) {
    output.error(`${(error as Error).message}\n\n${PROVISION_USAGE}`)
    return 2
  }
  const { values, positionals } = parsed
  if (values.help) {
    output.log(PROVISION_USAGE)
    return 0
  }
  if (positionals.length !== 1) {
    output.error(
      `${positionals.length ? 'Pass only one module' : 'Pass the module that exports the bus configuration'}\n\n${PROVISION_USAGE}`
    )
    return 2
  }
  const [modulePath] = positionals
  const dryRun = values['dry-run']

  let plans: Awaited<ReturnType<BusInstance['provision']>> = []
  let exitCode: number | undefined
  let unknownSentMessages: ProvisionReport['unknownSentMessages']
  try {
    const loaded = await loadBusConfiguration(
      modulePath,
      values.export,
      cwd,
      load
    )
    const bus = 'build' in loaded ? loaded.build() : loaded
    if (typeof bus.provision !== 'function') {
      output.error(
        `The bus in ${modulePath} can't be provisioned. Upgrade @node-ts/bus-core to a version with bus.provision().`
      )
      return 1
    }
    await runAndDispose(bus, output, async () => {
      const check = await checkSentMessages(
        bus,
        values.source ?? modulePath,
        values.export,
        cwd
      )
      exitCode = reportSentMessages(check, values.strict, output)
      if (exitCode === undefined) {
        unknownSentMessages = 'unknown' in check ? check.unknown : undefined
        plans = await bus.provision({ dryRun })
      }
    })
  } catch (error) {
    printFailure('Provisioning failed', error, output)
    return 1
  }

  if (exitCode !== undefined) {
    return exitCode
  }

  const report: ProvisionReport = {
    formatVersion: 1,
    dryRun,
    adapters: plans.map(({ adapter, resources, runtimePermissions }) => ({
      adapter,
      resources,
      ...(values.permissions && runtimePermissions
        ? { runtimePermissions }
        : {})
    })),
    ...(unknownSentMessages ? { unknownSentMessages } : {})
  }
  output.log(
    values.json
      ? JSON.stringify(report, undefined, 2)
      : formatProvisionReport(report, modulePath, values.permissions)
  )
  return 0
}
