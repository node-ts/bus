#!/usr/bin/env node
// Runs the documented quick start on the published packages, as a new user
// would: in an empty directory, with the commands, files and code of the
// Installation and Handling messages pages. It runs once as ES modules and
// once as CommonJS, in the CircleCI quick-start job after `deploy`.
//
// While `.changeset/` holds changesets the docs describe a version that isn't
// on npm yet, so it does nothing.
//
// npm's own settings apply, so to try it on another registry, set
// NPM_CONFIG_REGISTRY. Pass --even-if-pending to run it anyway.

import { spawn, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const PENDING_EXIT_CODE = 3
// npm can take a few minutes to serve a version that was just published
const INSTALL_ATTEMPTS = 20
const INSTALL_RETRY_MS = 30_000
const STARTUP_TIMEOUT_MS = 30_000
const SHUTDOWN_TIMEOUT_MS = 40_000
const EXPECTED_OUTPUT = /^Reserved room \S+ for booking \S+$/m

const read = path => readFileSync(join(ROOT, path), 'utf8')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// Doesn't keep this script running once what it's raced with is done
const timeout = ms =>
  new Promise(resolve => setTimeout(resolve, ms, 'nothing').unref())

const run = (command, args, cwd) => {
  console.log(`$ ${[command, ...args].join(' ')}`)
  const { status, error } = spawnSync(command, args, { cwd, stdio: 'inherit' })
  if (error) {
    throw error
  }
  return status === 0
}

const mustRun = (command, args, cwd) => {
  if (!run(command, args, cwd)) {
    throw new Error(`${[command, ...args].join(' ')} failed`)
  }
}

/** Finds something in a docs page, and fails if the page no longer has it */
const find = (page, pattern, description) => {
  const matches = [...page.matchAll(pattern)].map(match => match[1])
  if (!matches.length) {
    throw new Error(
      `The docs have no ${description} any more, so update .circleci/quick-start.mjs`
    )
  }
  return matches
}

const dedent = block => {
  const indent = /^ */.exec(block)[0].length
  return block.replace(new RegExp(`^ {0,${indent}}`, 'gm'), '')
}

/** The files a page says to create: a path in `src`, then the snippet that goes in it */
const documentedFiles = page => {
  const files = {}
  let path
  for (const [, source, snippet] of page.matchAll(
    /`(src\/[^`*]+\.ts)`|^ *<<< @\/snippets\/(\S+)$/gm
  )) {
    if (source) {
      path = source
    } else if (path) {
      files[path] = read(`docs/snippets/${snippet}`)
      path = undefined
    }
  }
  return files
}

/** Wraps the code that uses top-level `await`, as the CommonJS tip says to */
const toCommonJs = code => {
  if (!/^(const .* = )?await /m.test(code)) {
    return code
  }
  const lastImport = [...code.matchAll(/^(import|\} from) .*'$/gm)].at(-1)
  const end = lastImport.index + lastImport[0].length
  return `${code.slice(0, end)}

const main = async () => {${code.slice(end)}}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
`
}

const install = async (commands, directory, version) => {
  const [toolsCommand, packagesCommand] = commands
  mustRun(toolsCommand[0], toolsCommand.slice(1), directory)
  for (let attempt = 1; ; attempt++) {
    // `--prefer-online` so that a retry doesn't get the answer npm has cached
    const installed =
      run(
        packagesCommand[0],
        [...packagesCommand.slice(1), '--prefer-online'],
        directory
      ) &&
      JSON.parse(
        readFileSync(
          join(directory, 'node_modules/@node-ts/bus-core/package.json'),
          'utf8'
        )
      ).version
    if (installed === version) {
      return
    }
    if (attempt === INSTALL_ATTEMPTS) {
      throw new Error(
        `npm installed ${installed || 'nothing'} rather than @node-ts/bus-core ${version}`
      )
    }
    console.log(
      `npm doesn't serve @node-ts/bus-core ${version} yet. Trying again...`
    )
    await sleep(INSTALL_RETRY_MS)
  }
}

/** Runs the application until it has handled the command, then stops it as Ctrl+C does */
const runApplication = async directory => {
  console.log('$ node dist/index.js')
  const application = spawn(process.execPath, ['dist/index.js'], {
    cwd: directory,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const exited = new Promise((resolve, reject) => {
    application.on('error', reject)
    application.on('exit', (code, signal) => resolve(signal ?? code))
  })
  try {
    let output = ''
    const handled = new Promise(resolve => {
      application.stdout.on('data', data => {
        process.stdout.write(data)
        output += data
        if (EXPECTED_OUTPUT.test(output)) {
          resolve(true)
        }
      })
    })
    if (
      (await Promise.race([handled, exited, timeout(STARTUP_TIMEOUT_MS)])) !==
      true
    ) {
      throw new Error(`The command wasn't handled. Output: ${output}`)
    }
    application.kill('SIGINT')
    const result = await Promise.race([exited, timeout(SHUTDOWN_TIMEOUT_MS)])
    if (result !== 0 && result !== 'SIGINT') {
      throw new Error(`Ctrl+C should end the process, which gave ${result}`)
    }
  } finally {
    application.kill('SIGKILL')
  }
}

const quickStart = async commonJs => {
  console.log(`\n== ${commonJs ? 'CommonJS' : 'ES modules'}`)
  const installation = read('docs/getting-started/installation.md')
  const handlingMessages = read('docs/getting-started/handling-messages.md')
  const [packageJson, tsconfig] = find(
    installation,
    /^ *```json\n([\s\S]*?)^ *```$/gm,
    'package.json and tsconfig.json'
  ).map(dedent)
  const commands = find(
    installation,
    /^ *```sh \[npm\]\n *(npm i .*)$/gm,
    'npm install commands'
  ).map(command => command.split(' '))
  const files = {
    ...documentedFiles(installation),
    ...documentedFiles(handlingMessages)
  }
  const test = Object.keys(files).find(path => path.endsWith('.test.ts'))
  if (!files['src/index.ts'] || !test) {
    throw new Error(
      'The docs have no src/index.ts or test any more, so update .circleci/quick-start.mjs'
    )
  }

  const directory = mkdtempSync(join(tmpdir(), 'bus-quick-start-'))
  try {
    const manifest = JSON.parse(packageJson)
    if (commonJs) {
      delete manifest.type
    }
    writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest))
    writeFileSync(join(directory, 'tsconfig.json'), tsconfig)
    for (const [path, code] of Object.entries(files)) {
      mkdirSync(join(directory, dirname(path)), { recursive: true })
      writeFileSync(join(directory, path), commonJs ? toCommonJs(code) : code)
    }

    const { version } = JSON.parse(read('packages/bus-core/package.json'))
    await install(commands, directory, version)
    mustRun('npx', ['tsc'], directory)
    await runApplication(directory)
    mustRun(
      'node',
      [test.replace(/^src/, 'dist').replace(/\.ts$/, '.js')],
      directory
    )
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

const main = async () => {
  if (!process.argv.includes('--even-if-pending')) {
    const { status } = spawnSync(
      process.execPath,
      [join(ROOT, '.circleci/pending-changesets.mjs')],
      { stdio: ['ignore', 'ignore', 'inherit'] }
    )
    if (status === PENDING_EXIT_CODE) {
      console.log(
        'Changesets are pending, so the docs are ahead of npm. Skipping the quick start'
      )
      return
    }
    if (status !== 0) {
      throw new Error('Could not check for pending changesets')
    }
  }
  await quickStart(false)
  await quickStart(true)
  console.log('\nThe quick start works')
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
