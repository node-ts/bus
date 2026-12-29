// Checks the apps that create-bus-app creates, as someone who runs
// `npm create @node-ts/bus-app` gets them. Run after `pnpm build`.
//
//   node tools/check-created-apps.mjs [options] [<transport>-<persistence> ...]
//
// It packs every published package and serves them from a registry of its own,
// so nothing in an app is changed to test it. Then it creates an app for each
// combination, installs it, and type checks and tests it. The combinations
// given are also run, with Docker: first with `npm run dev`, and then in
// containers. Each is sent a command with `npm run send`, and stopped after the
// workflow's timeout: with one Ctrl+C, and with `docker compose stop`.
//
//   --only-run          Skip the combinations that aren't given
//   --port-offset <n>   Add this to the ports the apps' containers publish, for
//                       when the usual ones are taken
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const PACKAGES_DIR = join(import.meta.dirname, '..', 'packages')
const { TRANSPORTS, PERSISTENCES } = createRequire(import.meta.url)(
  join(PACKAGES_DIR, 'create-bus-app', 'dist', 'options.js')
)
const COMBINATIONS = Object.keys(TRANSPORTS).flatMap(transport =>
  Object.keys(PERSISTENCES).map(persistence => ({ transport, persistence }))
)
const nameOf = ({ transport, persistence }) => `${transport}-${persistence}`

const { values, positionals: toRun } = parseArgs({
  options: {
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

const workDir = mkdtempSync(join(tmpdir(), 'created-apps-'))

/**
 * Packs the published packages, as `pnpm publish` would
 * @returns the manifest and content of each, by name
 */
const packPackages = () => {
  const packed = new Map()
  for (const entry of readdirSync(PACKAGES_DIR)) {
    const dir = join(PACKAGES_DIR, entry)
    if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).private) {
      continue
    }
    const tarball = join(workDir, `${entry}.tgz`)
    execFileSync('pnpm', ['pack', '--out', tarball], { cwd: dir })
    const manifest = JSON.parse(
      execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], {
        encoding: 'utf8'
      })
    )
    packed.set(manifest.name, { manifest, content: readFileSync(tarball) })
  }
  return packed
}

/**
 * Serves packages the way the npm registry does
 * @returns its URL, and a function that closes it
 */
const startRegistry = async packages => {
  // Docker builds install from the URLs in package-lock.json, so it has to be
  // an address that they can reach too
  const host = toRun.length
    ? execFileSync(
        'docker',
        [
          'network',
          'inspect',
          'bridge',
          '--format',
          '{{(index .IPAM.Config 0).Gateway}}'
        ],
        { encoding: 'utf8' }
      ).trim()
    : '127.0.0.1'
  let url = ''
  const server = createServer((request, response) => {
    const path = decodeURIComponent(request.url.slice(1))
    const found = packages.get(path.replace(/\.tgz$/, ''))
    if (!found) {
      response.writeHead(404).end()
    } else if (path.endsWith('.tgz')) {
      response.end(found.content)
    } else {
      const { manifest, content } = found
      const integrity = `sha512-${createHash('sha512').update(content).digest('base64')}`
      const dist = { tarball: `${url}/${path}.tgz`, integrity }
      response.end(
        JSON.stringify({
          name: manifest.name,
          'dist-tags': { latest: manifest.version },
          versions: { [manifest.version]: { ...manifest, dist } }
        })
      )
    }
  })
  await new Promise(resolve => server.listen(0, host, resolve))
  url = `http://${host}:${server.address().port}`
  return { url, close: () => server.close() }
}

/**
 * Runs a command to its end, showing its output only if it fails
 */
const run = (command, args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env })
    let output = ''
    child.stdout.on('data', data => (output += data))
    child.stderr.on('data', data => (output += data))
    child.on('error', reject)
    child.on('close', code =>
      code === 0
        ? resolve(output)
        : reject(
            new Error(`${command} ${args.join(' ')} exited ${code}:\n${output}`)
          )
    )
  })

/**
 * Runs the app, sends it a command, and waits until its workflow has timed out. Then stops it, and expects it to end by
 * itself.
 * @param stop stops the app, given the process group that runs it
 * @returns what it logged
 */
const runUntilReleased = async (command, args, options, stop) => {
  // In a process group of its own, all of which gets the signal, as it does in
  // a terminal
  const child = spawn(command, args, { ...options, detached: true })
  let output = ''
  const closed = new Promise(resolve => child.on('close', resolve))
  const waiting = Promise.withResolvers()
  const released = new Promise(resolve => {
    const onData = data => {
      output += data
      if (/Waiting for messages/.test(output)) {
        waiting.resolve()
      }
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
        waiting.promise
          .then(() => run('npm', ['run', 'send'], options))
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
  edit('.env', /(localhost:)(\d+)/g)
}

const runApp = async (combination, options) => {
  if (portOffset) {
    movePorts(options.cwd)
  }
  const compose = (...args) => run('docker', ['compose', ...args], options)
  const services = new Set([
    TRANSPORTS[combination.transport].service,
    PERSISTENCES[combination.persistence].service
  ])
  try {
    await compose('up', '-d', '--wait', ...services)
    await run('npm', ['run', 'provision'], options)
    await runUntilReleased('npm', ['run', 'dev'], options, pid =>
      process.kill(-pid, 'SIGINT')
    )
    console.log('  npm run dev works')

    await compose('down', '--volumes')
    // Not with Ctrl+C: Compose can take one for two, and then kills the app
    // instead of waiting for it (#465)
    let stoppedAt
    const output = await runUntilReleased(
      'docker',
      ['compose', 'up', '--build'],
      options,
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
    console.log('  docker compose up works')
  } finally {
    await compose('down', '--volumes', '--rmi', 'local')
  }
}

let registry
try {
  registry = await startRegistry(packPackages())
  const env = {
    ...process.env,
    'npm_config_@node-ts:registry': registry.url,
    // Not the user's own, which would keep these packages
    npm_config_cache: join(workDir, 'npm-cache'),
    npm_config_prefer_offline: 'true',
    npm_config_yes: 'true'
  }
  for (const combination of COMBINATIONS) {
    const name = nameOf(combination)
    if (values['only-run'] && !toRun.includes(name)) {
      continue
    }
    const startedAt = Date.now()
    await run(
      'npm',
      [
        'create',
        '@node-ts/bus-app',
        name,
        '--',
        '--transport',
        combination.transport,
        '--persistence',
        combination.persistence
      ],
      { cwd: workDir, env }
    )
    const options = { cwd: join(workDir, name), env }
    await run('npm', ['install'], options)
    await run('npm', ['test'], options)
    console.log(`${name}: compiles, and its tests pass`)
    if (toRun.includes(name)) {
      await runApp(combination, options)
    }
    console.log(`  ${Math.round((Date.now() - startedAt) / 1_000)} s`)
  }
} finally {
  registry?.close()
  rmSync(workDir, { recursive: true, force: true })
}
