import { existsSync, readdirSync, statSync } from 'node:fs'
import { basename, relative, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { createApp, servicesOf } from './create-app'
import {
  Choices,
  DEFAULT_FRAMEWORK,
  FRAMEWORKS,
  PERSISTENCES,
  TRANSPORTS
} from './options'
import { processTerminal, Terminal } from './terminal'

const EXAMPLE =
  'npm create @node-ts/bus-app my-service -- --transport rabbitmq --persistence postgres'

const describeOptions = (options: Choices): string =>
  Object.entries(options)
    .map(
      ([name, { label, description }]) =>
        `  ${name.padEnd(10)} ${label}: ${description}`
    )
    .join('\n')

const USAGE = `Usage: npm create @node-ts/bus-app [directory] -- [options]

Creates a TypeScript service on @node-ts/bus in a new directory, named after it. In a terminal, it asks for what
isn't given.

Options:
  -f, --framework <name>    What it's built on (default: ${DEFAULT_FRAMEWORK})
  -t, --transport <name>    What it sends and receives messages with
  -p, --persistence <name>  Where it keeps workflows and messages to send later
  -h, --help                Show this help

Frameworks:
${describeOptions(FRAMEWORKS)}

Transports:
${describeOptions(TRANSPORTS)}

Persistences:
${describeOptions(PERSISTENCES)}

Example:
  ${EXAMPLE}`

/**
 * Longest name of an app. It starts the names of its workflows' tables, which Postgres cuts off at 63 characters.
 */
const MAX_NAME_LENGTH = 40

/**
 * Says why an app can't be created in a directory, if it can't
 */
const findDirectoryProblem = (directory: string): string | undefined => {
  const name = basename(directory)
  if (!/^[a-z][a-z0-9-]*$/.test(name) || name.length > MAX_NAME_LENGTH) {
    return `"${name}" can't be the name of a service, since its queue is named after it. Use at most ${MAX_NAME_LENGTH} lowercase letters, digits and hyphens, starting with a letter, such as my-service.`
  }
  if (!existsSync(directory)) {
    return undefined
  }
  if (!statSync(directory).isDirectory()) {
    return `${directory} is a file. Choose another name.`
  }
  try {
    // A new git repository is as good as empty
    return readdirSync(directory).some(entry => entry !== '.git')
      ? `${directory} isn't empty, and nothing in it is overwritten. Choose another name, or empty it first.`
      : undefined
  } catch (error) {
    return `${directory} can't be read: ${(error as Error).message}`
  }
}

const findOptionProblem = (
  flag: string,
  name: string | undefined,
  options: Choices
): string | undefined =>
  name === undefined || Object.hasOwn(options, name)
    ? undefined
    : `There's no ${flag} "${name}". Choose one of: ${Object.keys(options).join(', ')}.`

const askDirectory = async (
  terminal: Terminal,
  cwd: string
): Promise<string | undefined> => {
  for (;;) {
    const answer = await terminal.ask('Name of the service (my-service): ')
    if (answer === undefined) {
      return undefined
    }
    const directory = resolve(cwd, answer.trim() || 'my-service')
    const problem = findDirectoryProblem(directory)
    if (!problem) {
      return directory
    }
    terminal.log(problem)
  }
}

const askOption = async (
  terminal: Terminal,
  kind: string,
  options: Choices
): Promise<string | undefined> => {
  const names = Object.keys(options)
  terminal.log(`\n${kind}:`)
  names.forEach((name, index) =>
    terminal.log(
      `  ${index + 1}. ${options[name].label}: ${options[name].description}`
    )
  )
  for (;;) {
    const answer = await terminal.ask(`Choose 1-${names.length} (1): `)
    if (answer === undefined) {
      return undefined
    }
    const choice = answer.trim().toLowerCase() || '1'
    const name = names.includes(choice) ? choice : names[Number(choice) - 1]
    if (name) {
      return name
    }
    terminal.log(`Type a number from 1 to ${names.length}.`)
  }
}

/**
 * Runs `npm create @node-ts/bus-app`
 * @param args the arguments after the command
 * @param terminal where to write, and ask questions
 * @param cwd the directory that a relative one is resolved against
 * @returns the process exit code: 0 once the app is created, 1 if it can't be, 2 for a usage error, and 130 if the
 * questions were interrupted
 */
export const runCli = async (
  args: string[],
  terminal: Terminal = processTerminal,
  cwd: string = process.cwd()
): Promise<number> => {
  const fail = (message: string, exitCode: number) => {
    terminal.error(message)
    return exitCode
  }
  const parse = () =>
    parseArgs({
      // npm takes the `--` before the options out, and pnpm passes it on
      args: args.filter(arg => arg !== '--'),
      options: {
        framework: { type: 'string', short: 'f' },
        transport: { type: 'string', short: 't' },
        persistence: { type: 'string', short: 'p' },
        help: { type: 'boolean', short: 'h' }
      },
      allowPositionals: true
    })
  let parsed: ReturnType<typeof parse>
  try {
    parsed = parse()
  } catch (error) {
    return fail(`${(error as Error).message}\n\n${USAGE}`, 2)
  }
  const { values, positionals } = parsed

  if (values.help) {
    terminal.log(USAGE)
    return 0
  }
  if (positionals.length > 1) {
    // npm keeps the options before a `--` for itself, and passes on their values
    return fail(
      `Expected one directory, but got: ${positionals.join(' ')}\nWith npm, options go after a \`--\`, such as:\n  ${EXAMPLE}`,
      2
    )
  }
  const optionProblem =
    findOptionProblem('framework', values.framework, FRAMEWORKS) ??
    findOptionProblem('transport', values.transport, TRANSPORTS) ??
    findOptionProblem('persistence', values.persistence, PERSISTENCES)
  if (optionProblem) {
    return fail(optionProblem, 2)
  }
  const missing = [
    ...(positionals.length ? [] : ['a directory']),
    ...(values.transport ? [] : ['--transport']),
    ...(values.persistence ? [] : ['--persistence'])
  ]
  if (missing.length && !terminal.isInteractive) {
    return fail(
      `There's no terminal to ask in, so give ${missing.join(' and ')} too.\n\n${USAGE}`,
      2
    )
  }

  const given = positionals.length ? resolve(cwd, positionals[0]) : undefined
  const directoryProblem = given && findDirectoryProblem(given)
  if (directoryProblem) {
    return fail(directoryProblem, 1)
  }

  const cancelled = () => fail('\nCancelled. Nothing was created.', 130)
  const directory = given ?? (await askDirectory(terminal, cwd))
  if (directory === undefined) {
    return cancelled()
  }
  // It has a default, so a command that gives everything else isn't asked for it
  const framework =
    values.framework ??
    (missing.length
      ? await askOption(terminal, 'Framework', FRAMEWORKS)
      : DEFAULT_FRAMEWORK)
  if (framework === undefined) {
    return cancelled()
  }
  const transport =
    values.transport ?? (await askOption(terminal, 'Transport', TRANSPORTS))
  if (transport === undefined) {
    return cancelled()
  }
  const persistence =
    values.persistence ??
    (await askOption(terminal, 'Persistence', PERSISTENCES))
  if (persistence === undefined) {
    return cancelled()
  }

  const app = {
    name: basename(directory),
    framework,
    transport,
    persistence
  }
  try {
    createApp(directory, app)
  } catch (error) {
    return fail(
      `${app.name} could not be created: ${(error as Error).message}`,
      1
    )
  }

  const path = relative(cwd, directory)
  terminal.log(
    [
      '',
      `Created ${app.name}, ${framework === DEFAULT_FRAMEWORK ? '' : `on ${FRAMEWORKS[framework].label}, `}with ${TRANSPORTS[transport].label} as its transport and ${PERSISTENCES[persistence].label} as its persistence.`,
      '',
      'Next, with Docker running:',
      '',
      ...(path ? [`  cd ${/^[\w./-]+$/.test(path) ? path : `"${path}"`}`] : []),
      '  npm install',
      `  docker compose up -d --wait ${servicesOf(app).join(' ')}`,
      '  npm run provision',
      `  npm run ${FRAMEWORKS[framework].run}`,
      '',
      'Then, in another terminal, send it a command:',
      '',
      `  ${FRAMEWORKS[framework].send}`,
      '',
      'README.md says what these do, and what to change first.'
    ].join('\n')
  )
  return 0
}
