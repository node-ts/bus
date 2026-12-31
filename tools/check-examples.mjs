// Does what the tutorial and the READMEs of the examples say, as a reader would. Run after `pnpm build`.
//
//   node tools/check-examples.mjs [--port-offset <n>] [tutorial | ddd-tutorial | <example>] ...
//
// A tutorial starts in an empty folder, and has to end with the files of its example, such as examples/order-fulfilment. An
// example's README is followed in a copy of its folder. The packages come from this branch, through a registry of its own.
//
// What it does with a page, from top to bottom:
//
//   <<< @/a/file.ts{2,5} [src/file.ts]   Writes the file to src/file.ts. The lines highlighted in one that was there
//                                        before have to be those that changed.
//   ```sh                                Runs the commands to their end
//   ```sh [Sales]                        Runs the command in the terminal called Sales, and leaves it running
//   ```text                              What the last command has to have printed. Its failure is only expected if this
//                                        shows an error.
//   ```text [Sales]                      What the terminal has to print, in any order, since the output shown before
//   Press Ctrl+C in the Sales terminal   Stops what runs there, which has to end by itself. Also "in every terminal".
//
// In output, `…` stands for anything.
//
// Whatever else a command prints is ignored, except for a message that failed or a service that crashed: that fails the
// check, unless the page shows the failure.
import { spawn, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { run, startRegistry } from './local-registry.mjs'

const ROOT = join(import.meta.dirname, '..')
const EXAMPLES = join(ROOT, 'examples')
/**
 * The pages of each tutorial, and the example that it builds
 */
const TUTORIALS = {
  tutorial: {
    example: 'order-fulfilment',
    folder: 'tutorial',
    pages: [
      'first-message',
      'broker-and-database',
      'second-service',
      'failures',
      'saga',
      'containers'
    ]
  },
  'ddd-tutorial': {
    example: 'ddd-order',
    folder: 'ddd/tutorial',
    pages: ['aggregate', 'handlers', 'postgres']
  }
}

const { values, positionals } = parseArgs({
  options: { 'port-offset': { type: 'string', default: '0' } },
  allowPositionals: true
})
const portOffset = Number(values['port-offset'])
/**
 * Adds the offset to the ports that containers publish on this machine
 */
const movePorts = text =>
  text.replace(
    /\b(localhost|127\.0\.0\.1):(\d{4,5})\b/g,
    (_, host, port) => `${host}:${Number(port) + portOffset}`
  )

/**
 * Commands that show something a few seconds after it happened, so a reader who's this fast has to run them again
 */
const LAGS_BEHIND =
  /rabbitmqctl -q list_queues|logs filter-log-events|compose logs/

/**
 * Reads what a page tells its reader to do, in order
 */
const parsePage = markdown =>
  [
    ...markdown.matchAll(
      /^ *<<< @\/(?<source>[^\s{]+)(?:\{(?<lines>[^}]*)\})?(?: \[(?<path>.+)\])?$|^(?<indent> *)```(?<language>\w+)(?: \[(?<terminal>.+)\])?\n(?<code>[^]*?)^\k<indent>```$|Press\s+Ctrl\+C\s+in\s+(?:the\s+(?<stopped>\w+)|(?<all>every))\s+terminal/gm
    )
  ].map(({ groups }) => groups)

/**
 * The numbers of the lines that are new or changed, as VitePress' highlights write them, such as `2,5-7`
 */
const changedLines = (before, after) => {
  // Exits 1 if they differ
  const { stdout } = spawnSync(
    'git',
    ['diff', '--no-index', '--unified=0', before, after],
    { encoding: 'utf8' }
  )
  return [...stdout.matchAll(/^@@ .* \+(\d+)(?:,(\d+))? @@/gm)]
    .map(([, start, count = '1']) => [Number(start), Number(count)])
    .filter(([, count]) => count > 0)
    .map(([start, count]) =>
      count === 1 ? `${start}` : `${start}-${start + count - 1}`
    )
    .join(',')
}

/**
 * Finds each line of the output that a page shows
 * @returns where the last of them ends, or undefined if one isn't there yet
 */
const findOutput = (shown, output) => {
  let end = 0
  for (const line of movePorts(shown).split('\n')) {
    if (!line.replaceAll('…', '').trim()) {
      continue
    }
    const pattern = line
      .trim()
      .split('…')
      .map(part => RegExp.escape(part).replace(/(?:\\x20| )+/g, '\\s+'))
      .join('.*')
    const match = new RegExp(`^\\s*${pattern}\\s*$`, 'm').exec(output)
    if (!match) {
      return undefined
    }
    end = Math.max(end, match.index + match[0].length)
  }
  return end
}

/**
 * What failed, according to the output of a command: messages by their name, as the bus logs them, and containers
 */
const failuresIn = output => [
  ...[
    ...output.matchAll(
      /Message was unsuccessfully handled|Moving message to the dead letter queue/g
    )
  ].map(({ index }) => {
    const [, name] =
      /messageName: '([^']+)'/.exec(output.slice(index, index + 500)) ?? []
    return `the message ${name}`
  }),
  ...[...output.matchAll(/^.* exited with code [1-9]\d*/gm)].map(([line]) =>
    line.trim()
  )
]

/**
 * Fails if something in the output failed that the page doesn't show failing. What it shows can still look right, such as
 * when a handler throws after it printed its line.
 * @param shown what the page shows of the output
 */
const assertNothingFailed = (command, output, shown = '') => {
  const expected = failuresIn(shown)
  const unexpected = failuresIn(output).filter(
    failure => !expected.includes(failure)
  )
  if (unexpected.length) {
    throw new Error(
      `${command} shows a failure that the page doesn't: ${[...new Set(unexpected)].join(', ')}\nIt printed:\n${output}`
    )
  }
}

/**
 * A command that keeps running, in a process group of its own, all of which gets Ctrl+C as it does in a terminal
 */
class Terminal {
  output = ''
  shownUntil = 0
  shown = ''
  isStopped = false

  constructor(name, command, options) {
    this.name = name
    this.command = command
    this.child = spawn('bash', ['-c', command], { ...options, detached: true })
    this.child.stdout.on('data', data => (this.output += data))
    this.child.stderr.on('data', data => (this.output += data))
    this.closed = new Promise(resolve => this.child.on('close', resolve))
  }

  get isRunning() {
    return this.child.exitCode === null && this.child.signalCode === null
  }

  async waitFor(shown) {
    this.shown += `${shown}\n`
    const deadline = Date.now() + 180_000
    for (;;) {
      const end = findOutput(shown, this.output.slice(this.shownUntil))
      if (end !== undefined) {
        this.shownUntil += end
        return
      }
      if (!this.isRunning || Date.now() > deadline) {
        throw new Error(
          `The ${this.name} terminal should print:\n${shown}\n${this.isRunning ? 'It printed' : 'It ended with'}:\n${this.output}`
        )
      }
      await sleep(100)
    }
  }

  /**
   * Presses Ctrl+C, and checks that nothing failed while it ran
   */
  async stop() {
    if (!this.isRunning) {
      throw new Error(
        `The ${this.name} terminal ended by itself. It printed:\n${this.output}`
      )
    }
    this.isStopped = true
    process.kill(-this.child.pid, 'SIGINT')
    const timeout = setTimeout(() => this.kill(), 60_000)
    await this.closed
    clearTimeout(timeout)
    if (this.child.signalCode === 'SIGKILL') {
      throw new Error(
        `${this.command} didn't end a minute after Ctrl+C:\n${this.output}`
      )
    }
    assertNothingFailed(
      `The ${this.name} terminal`,
      this.output,
      movePorts(this.shown)
    )
  }

  kill() {
    if (this.isRunning) {
      process.kill(-this.child.pid, 'SIGKILL')
    }
  }
}

/**
 * Does what the pages say in a folder, and then removes the containers
 */
const follow = async (pages, cwd, env) => {
  const options = { cwd, env }
  const terminals = new Map()
  const wrongHighlights = []
  let lastCommand = ''
  let lastOutput = ''
  const laggingCommands = new Set()

  // It can fail too, until there's something to show
  const runLagging = (command = lastCommand) =>
    run('bash', ['-ec', command], options).catch(error => error.message)

  const steps = {
    writeFile({ source, lines, path }) {
      const content = movePorts(
        readFileSync(join(ROOT, 'docs', source), 'utf8')
      )
      const file = join(cwd, path)
      if (existsSync(file)) {
        const next = `${file}.next`
        writeFileSync(next, content)
        const changed = changedLines(file, next)
        rmSync(next)
        const highlighted = lines?.replace(/ .*/, '') ?? ''
        if (changed !== highlighted) {
          // All of them at the end, since each takes a run to find
          wrongHighlights.push(`${path}{${changed}}`)
        }
      }
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, content)
    },
    async runToEnd({ code }, next) {
      const isErrorShown =
        next?.language === 'text' && !next.terminal && /error/i.test(next.code)
      lastCommand = movePorts(code)
      if (LAGS_BEHIND.test(lastCommand)) {
        laggingCommands.add(lastCommand)
        lastOutput = await runLagging()
        return
      }
      lastOutput = await run('bash', ['-ec', lastCommand], options).then(
        output => {
          if (isErrorShown) {
            throw new Error(`${code} should fail, as the page shows`)
          }
          assertNothingFailed(code, output)
          return output
        },
        error => {
          if (!isErrorShown) {
            throw error
          }
          return error.message
        }
      )
    },
    runInTerminal({ terminal: name, code }) {
      if (terminals.get(name)?.isStopped === false) {
        throw new Error(
          `The page doesn't say to stop the ${name} terminal before: ${code}`
        )
      }
      terminals.set(name, new Terminal(name, movePorts(code), options))
    },
    async expectOutput({ terminal, code }) {
      if (terminal) {
        await terminals.get(terminal).waitFor(code)
        return
      }
      const deadline = Date.now() + 60_000
      while (findOutput(code, lastOutput) === undefined) {
        if (!LAGS_BEHIND.test(lastCommand) || Date.now() > deadline) {
          throw new Error(`Expected:\n${code}\nIt printed:\n${lastOutput}`)
        }
        await sleep(1_000)
        lastOutput = await runLagging()
      }
    },
    async stopTerminals({ stopped }) {
      for (const [name, terminal] of terminals) {
        if (!terminal.isStopped && (!stopped || stopped === name)) {
          await terminal.stop()
        }
      }
    },
    /**
     * A failure is logged after what the handler printed, so it can come after the page's last output
     */
    async assertNoLateFailures() {
      if (laggingCommands.size) {
        await sleep(5_000)
      }
      for (const command of laggingCommands) {
        assertNothingFailed(command, await runLagging(command))
      }
    }
  }

  try {
    for (const page of pages) {
      const startedAt = Date.now()
      const parsed = parsePage(readFileSync(page, 'utf8'))
      for (const [index, step] of parsed.entries()) {
        if (step.source) {
          steps.writeFile(step)
        } else if (step.stopped || step.all) {
          await steps.stopTerminals(step)
        } else if (step.language === 'text') {
          await steps.expectOutput(step)
        } else if (step.language === 'sh' && step.terminal) {
          steps.runInTerminal(step)
        } else if (step.language === 'sh') {
          await steps.runToEnd(step, parsed[index + 1])
        }
      }
      console.log(
        `  ${page.slice(ROOT.length + 1)}: ${Math.round((Date.now() - startedAt) / 1_000)} s`
      )
    }
    await steps.assertNoLateFailures()
    await steps.stopTerminals({})
    if (wrongHighlights.length) {
      throw new Error(
        `Highlight the lines that changed: ${wrongHighlights.join(' ')}`
      )
    }
  } finally {
    terminals.forEach(terminal => terminal.kill())
    if (existsSync(join(cwd, 'compose.yaml'))) {
      await run('docker', ['compose', 'down', '--volumes', '--rmi', 'local'], {
        cwd,
        env
      })
    }
  }
}

/**
 * The files of a project, without those that npm, the compiler and its reader make
 */
const filesOf = directory =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry =>
      join(entry.parentPath, entry.name).slice(directory.length + 1)
    )
    .filter(
      path =>
        !/(^|\/)(node_modules|dist)\//.test(path) &&
        !['README.md', 'package-lock.json'].includes(path)
    )

const assertSameFiles = (directory, expected) => {
  const paths = new Set([...filesOf(directory), ...filesOf(expected)])
  const read = (root, path) =>
    existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : ''
  const different = [...paths].filter(
    path => read(directory, path) !== movePorts(read(expected, path))
  )
  if (different.length) {
    throw new Error(
      `The tutorial doesn't end with the files of ${expected.slice(ROOT.length + 1)}: ${different.join(', ')}`
    )
  }
}

/**
 * Copies an example, on the moved ports
 */
const copyExample = (name, directory) => {
  const example = join(EXAMPLES, name)
  for (const path of filesOf(example)) {
    mkdirSync(dirname(join(directory, path)), { recursive: true })
    cpSync(join(example, path), join(directory, path))
    writeFileSync(
      join(directory, path),
      movePorts(readFileSync(join(example, path), 'utf8'))
    )
  }
}

const workDir = mkdtempSync(join(tmpdir(), 'examples-'))
const registry = await startRegistry({ reachableFromDocker: true })

const check = async name => {
  const directory = join(workDir, name)
  mkdirSync(directory)
  const project = process.env.COMPOSE_PROJECT_NAME ?? 'examples'
  const env = { ...registry.env, COMPOSE_PROJECT_NAME: `${project}-${name}` }
  const tutorial = TUTORIALS[name]
  if (tutorial) {
    const pages = tutorial.pages.map(page =>
      join(ROOT, 'docs', tutorial.folder, `${page}.md`)
    )
    await follow(pages, directory, env)
    assertSameFiles(directory, join(EXAMPLES, tutorial.example))
    return
  }
  copyExample(name, directory)
  // Images install from the URLs in it, which would be npm's without it
  await run('npm', ['install', '--package-lock-only'], { cwd: directory, env })
  await follow([join(EXAMPLES, name, 'README.md')], directory, env)
}

try {
  // At the same time, except for a tutorial and the example that it builds, which use the same ports
  const projects = Map.groupBy(
    positionals,
    name => TUTORIALS[name]?.example ?? name
  )
  const results = await Promise.allSettled(
    [...projects.values()].map(async names => {
      for (const name of names) {
        await check(name)
      }
    })
  )
  const failures = results.flatMap(({ reason }) => reason ?? [])
  if (failures.length) {
    throw new AggregateError(failures, `${failures.length} failed`)
  }
} finally {
  registry.close()
  rmSync(workDir, { recursive: true, force: true })
}
