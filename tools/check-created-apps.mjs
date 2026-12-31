// Checks the apps that create-bus-app creates, as someone who runs
// `npm create @node-ts/bus-app` gets them. Run after `pnpm build`.
//
//   node tools/check-created-apps.mjs [options] [<combination> ...]
//
// A combination is <transport>-<persistence>, after nestjs- for an app on
// NestJS, such as rabbitmq-postgres and nestjs-sqs-postgres.
//
// It packs every published package and serves them from a registry of its own,
// so nothing in an app is changed to test it. Then it creates an app for each
// combination, installs it, and type checks and tests it. Of those on NestJS,
// it only does that for one of each transport, since they share the options'
// settings and services with the plain ones. The combinations given are also
// run, with Docker: first with `npm run dev` or `npm run start:dev`, and then
// in containers. Each is sent a command, as the app's README says, and stopped
// after the workflow's timeout: with one Ctrl+C, and with `docker compose stop`.
// Those are done one after another, beside the ones that aren't run, since they
// mostly wait. So each line of output starts with the app that it's about.
//
//   --framework <name>  Of the combinations that aren't given, skip those that
//                       aren't on this one, which is none or nestjs
//   --only-run          Skip every combination that isn't given
//   --port-offset <n>   Add this to the ports the apps' containers publish, for
//                       when the usual ones are taken
import { spawn } from 'node:child_process'
import {
  accessSync,
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { run, startRegistry } from './local-registry.mjs'

const PACKAGES_DIR = join(import.meta.dirname, '..', 'packages')
const { DEFAULT_FRAMEWORK, FRAMEWORKS, TRANSPORTS, PERSISTENCES } =
  createRequire(import.meta.url)(
    join(PACKAGES_DIR, 'create-bus-app', 'dist', 'options.js')
  )
const COMBINATIONS = Object.keys(FRAMEWORKS).flatMap(framework =>
  Object.keys(TRANSPORTS).flatMap((transport, row) =>
    Object.keys(PERSISTENCES).map((persistence, column, { length }) => ({
      framework,
      transport,
      persistence,
      // Whether it's created without being given: with a framework, each
      // transport once, with the persistences in turn
      isDefault: framework === DEFAULT_FRAMEWORK || row % length === column
    }))
  )
)
const nameOf = ({ framework, transport, persistence }) =>
  [
    ...(framework === DEFAULT_FRAMEWORK ? [] : [framework]),
    transport,
    persistence
  ].join('-')

const { values, positionals: toRun } = parseArgs({
  options: {
    framework: { type: 'string' },
    'only-run': { type: 'boolean', default: false },
    'port-offset': { type: 'string', default: '0' }
  },
  allowPositionals: true
})
const portOffset = Number(values['port-offset'])
const unknown = toRun.filter(
  name => !COMBINATIONS.some(combination => nameOf(combination) === name)
)
if (unknown.length) {
  console.error(
    `No such combination: ${unknown.join(', ')}. There are: ${COMBINATIONS.map(nameOf).join(', ')}`
  )
  process.exit(2)
}

if (values.framework && !Object.hasOwn(FRAMEWORKS, values.framework)) {
  console.error(
    `No such framework: ${values.framework}. There are: ${Object.keys(FRAMEWORKS).join(', ')}`
  )
  process.exit(2)
}

const workDir = mkdtempSync(join(tmpdir(), 'created-apps-'))

/**
 * Runs the app, sends it a command, and waits until its workflow has timed out. Then stops it, and expects it to end by
 * itself.
 * @param ask asks the running app for a room, given a function that waits until it has started that many times
 * @param stop stops the app, given the process group that runs it
 * @returns what it logged
 */
const runUntilReleased = async (command, args, options, ask, stop) => {
  // In a process group of its own, all of which gets the signal, as it does in
  // a terminal
  const child = spawn(command, args, { ...options, detached: true })
  let output = ''
  const closed = new Promise(resolve => child.on('close', resolve))
  const starts = [Promise.withResolvers(), Promise.withResolvers()]
  const started = times => starts[times - 1].promise
  const released = new Promise(resolve => {
    const onData = data => {
      output += data
      const { length } =
        output.match(
          /Waiting for messages|application successfully started/g
        ) ?? []
      starts.slice(0, length).forEach(({ resolve }) => resolve())
      if (/Reserved room-1/.test(output) && /Released room-1/.test(output)) {
        resolve(true)
      }
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
  })
  const within = (promise, ms, problem) => {
    let timer
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(`${command} ${args.join(' ')} ${problem}:\n${output}`)
            ),
          ms
        )
      })
    ]).finally(() => clearTimeout(timer))
  }
  try {
    await within(
      Promise.race([
        started(1)
          .then(() => ask(started))
          .then(() => released),
        closed.then(code => {
          throw new Error(`${command} exited ${code}:\n${output}`)
        })
      ]),
      300_000,
      'handled no message and timeout in 5 minutes'
    )
    await stop(child.pid)
    await within(closed, 60_000, "didn't end a minute after it was stopped")
    return output
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      process.kill(-child.pid, 'SIGKILL')
    }
  }
}

/**
 * Expects a built app to stop when it's started before it's provisioned, with the error that says how to do that
 */
const expectNotProvisioned = async (main, options) => {
  const problem = await run('node', [main], options).then(
    () => 'It ended without an error',
    error => error.message
  )
  if (!/ResourcesNotProvisioned[^]*bus provision/.test(problem)) {
    throw new Error(`The app isn't provisioned, and didn't say so: ${problem}`)
  }
}

const movePorts = directory => {
  const edit = (file, pattern) => {
    const path = join(directory, file)
    const content = readFileSync(path, 'utf8')
    writeFileSync(
      path,
      content.replace(
        pattern,
        (_, before, port) => `${before}${Number(port) + portOffset}`
      )
    )
  }
  edit('compose.yaml', /(- '127\.0\.0\.1:)(\d+)(?=:\d+')/g)
  edit('.env', /(localhost:|^PORT=)(\d+)/gm)
}

const runApp = async (combination, options) => {
  const name = nameOf(combination)
  if (portOffset) {
    movePorts(options.cwd)
  }
  const framework = FRAMEWORKS[combination.framework]
  const [send, ...sendArgs] = framework.send
    .replace(/(?<=localhost:)\d+/, port => Number(port) + portOffset)
    .split(' ')
  const ask = () => run(send, sendArgs, options)
  const compose = (...args) => run('docker', ['compose', ...args], options)
  const services = new Set([
    TRANSPORTS[combination.transport].service,
    PERSISTENCES[combination.persistence].service
  ])
  try {
    await compose('up', '-d', '--wait', ...services)
    if (combination.framework !== DEFAULT_FRAMEWORK) {
      // The plain apps start the bus themselves, which its own tests cover
      await expectNotProvisioned(framework.shared.main, options)
    }
    await run('npm', ['run', 'provision'], options)
    // Nest's watches the code, and has to end the old process before it starts
    // the new one, or that finds its port taken
    const restartAndAsk = async started => {
      appendFileSync(join(options.cwd, 'src', 'main.ts'), '// Changed\n')
      await started(2)
      await ask()
    }
    await runUntilReleased(
      'npm',
      ['run', framework.run],
      options,
      combination.framework === 'nestjs' ? restartAndAsk : ask,
      pid => process.kill(-pid, 'SIGINT')
    )
    console.log(`${name}: npm run ${framework.run} works`)

    await compose('down', '--volumes')
    // Not with Ctrl+C: Compose can take one for two, and then kills the app
    // instead of waiting for it (#465)
    let stoppedAt
    const output = await runUntilReleased(
      'docker',
      ['compose', 'up', '--build'],
      options,
      ask,
      () => {
        stoppedAt = new Date().toISOString()
        return compose('stop')
      }
    )
    const id = await compose('ps', '--all', '--quiet', 'app')
    const state = JSON.parse(
      await run(
        'docker',
        ['inspect', '--format', '{{json .State}}', id.trim()],
        options
      )
    )
    // 137 if it had to be killed. The times tell whether that was after its
    // grace period, and so whether it hung.
    if (state.Status !== 'exited' || state.ExitCode !== 0) {
      throw new Error(
        `The app's container was asked to stop at ${stoppedAt}, and didn't by itself: ${JSON.stringify(state)}\n${output}`
      )
    }
    console.log(`${name}: docker compose up works`)
  } finally {
    await compose('down', '--volumes', '--rmi', 'local')
  }
}

/**
 * Creates an app, as someone who runs `npm create @node-ts/bus-app` does
 * @returns where it is, and the environment for its commands
 */
const create = async (combination, env) => {
  const name = nameOf(combination)
  await run(
    'npm',
    [
      'create',
      '@node-ts/bus-app',
      name,
      '--',
      // The default isn't given, as it wasn't before there was a choice
      ...(combination.framework === DEFAULT_FRAMEWORK
        ? []
        : ['--framework', combination.framework]),
      '--transport',
      combination.transport,
      '--persistence',
      combination.persistence
    ],
    { cwd: workDir, env }
  )
  return { cwd: join(workDir, name), env }
}

/**
 * pnpm fails an install over a dependency's install script, unless the app says whether it may run. npm, which these
 * apps are installed with, runs it and says nothing, so its lockfile is what shows that there is one.
 */
const expectInstallScriptsDecided = ({ cwd }) => {
  const { packages } = JSON.parse(
    readFileSync(join(cwd, 'package-lock.json'), 'utf8')
  )
  const workspace = join(cwd, 'pnpm-workspace.yaml')
  const decided = existsSync(workspace) ? readFileSync(workspace, 'utf8') : ''
  const undecided = Object.entries(packages)
    // Not those for other platforms, which aren't installed
    .filter(([, { hasInstallScript, os }]) => hasInstallScript && !os)
    .map(([path]) => path.split('node_modules/').at(-1))
    .filter(name => !decided.includes(`\n  ${name}: `))
  if (undecided.length) {
    throw new Error(
      `pnpm can't install the app: add ${undecided.join(', ')} to ignoredBuilds in create-bus-app's options.ts, if the app runs without its install script`
    )
  }
}

/**
 * Installs, compiles and tests an app, and runs it if it was given
 */
const check = async (combination, options) => {
  const name = nameOf(combination)
  const startedAt = Date.now()
  await run('npm', ['install'], options)
  expectInstallScriptsDecided(options)
  // The app's own AGENTS.md leads to it
  accessSync(
    join(options.cwd, 'node_modules', '@node-ts', 'bus-core', 'AGENTS.md')
  )
  await run('npm', ['test'], options)
  if (combination.framework !== DEFAULT_FRAMEWORK) {
    // The plain apps compile their tests too, and every option is run on them
    await run('npx', ['tsc', '--noEmit'], options)
    // Reads the settings, so a wrong name fails here without running the app
    await run('npm', ['run', 'provision', '--', '--dry-run'], options)
  }
  console.log(`${name}: compiles, and its tests pass`)
  if (toRun.includes(name)) {
    await runApp(combination, options)
  }
  console.log(`${name}: took ${Math.round((Date.now() - startedAt) / 1_000)} s`)
}

/**
 * Checks apps one after another, and stops at the first that fails
 */
const checkInTurn = async apps => {
  for (const { combination, options } of apps) {
    try {
      await check(combination, options)
    } catch (error) {
      // Not thrown, so that what's running beside it finishes, and removes its containers
      console.error(`${nameOf(combination)}: failed. ${error.stack}`)
      process.exitCode = 1
      return
    }
  }
}

let registry
try {
  registry = await startRegistry({ reachableFromDocker: toRun.length > 0 })
  const selected = COMBINATIONS.filter(
    combination =>
      toRun.includes(nameOf(combination)) ||
      (!values['only-run'] &&
        combination.isDefault &&
        (values.framework ?? combination.framework) === combination.framework)
  )
  // One at a time, since npm installs create-bus-app into one folder of its cache for all of them
  const apps = []
  for (const combination of selected) {
    apps.push({
      combination,
      options: await create(combination, registry.env)
    })
  }
  const isRun = ({ combination }) => toRun.includes(nameOf(combination))
  await Promise.all([
    checkInTurn(apps.filter(app => !isRun(app))),
    checkInTurn(apps.filter(isRun))
  ])
} finally {
  registry?.close()
  rmSync(workDir, { recursive: true, force: true })
}
