#!/usr/bin/env node
// Does what the Installation and Handling messages pages say, as a new user
// would: in an empty directory, with the files and commands of the pages, and
// the packages that npm serves. The CircleCI quick-start job runs it after a
// release. To try it on another registry, set NPM_CONFIG_REGISTRY.

import { execSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const read = path => readFileSync(join(import.meta.dirname, '..', path), 'utf8')
const directory = mkdtempSync(join(tmpdir(), 'bus-quick-start-'))
const write = (path, content) => {
  mkdirSync(dirname(join(directory, path)), { recursive: true })
  writeFileSync(join(directory, path), content)
}
const run = command => {
  console.log(`$ ${command}`)
  execSync(command, { cwd: directory, stdio: 'inherit' })
}

// npm can take a few minutes to serve a version that was just published. This
// is the request that `npm i` makes, so it can't get an older answer than this
const registry = execSync('npm config get registry', { encoding: 'utf8' })
const latest = async name => {
  const response = await fetch(new URL(name, registry), {
    headers: { accept: 'application/vnd.npm.install-v1+json' }
  })
  return response.ok && (await response.json())['dist-tags'].latest
}
for (const path of ['bus-core', 'bus-messages']) {
  const { name, version } = JSON.parse(read(`packages/${path}/package.json`))
  for (let attempt = 1; (await latest(name)) !== version; attempt++) {
    if (attempt === 20) throw new Error(`npm doesn't serve ${name} ${version}`)
    console.log(`Waiting until npm serves ${name} ${version}`)
    await sleep(30_000)
  }
}

const pages =
  read('docs/getting-started/installation.md') +
  read('docs/getting-started/handling-messages.md')
const [manifest, tsconfig] = pages.matchAll(/```json\n(.*?)```/gs)
write('package.json', manifest[1])
write('tsconfig.json', tsconfig[1])
// Each file of the project, then the snippet that goes in it
for (const [, path, snippet] of pages.matchAll(
  /`(src\/\S+)`(?: with)?:\s+<<< @\/snippets\/(\S+)/g
)) {
  write(path, read(`docs/snippets/${snippet}`))
}
for (const [, command] of pages.matchAll(/```sh \[npm\]\n *(.*)/g)) {
  run(command)
}
run('npx tsc')
run('node dist/reserve-room-handler.test.js')

console.log('$ node dist/index.js')
const { error, stdout, status, signal } = spawnSync('node', ['dist/index.js'], {
  cwd: directory,
  stdio: ['ignore', 'pipe', 'inherit'],
  encoding: 'utf8',
  // Ctrl+C, once it has had the time to handle the command
  timeout: 10_000,
  killSignal: 'SIGINT'
})
console.log(stdout)
if (!/^Reserved room \S+ for booking \S+$/m.test(stdout)) {
  throw new Error('The command was not handled')
}
if (error?.code !== 'ETIMEDOUT') {
  throw new Error(
    `It should run until Ctrl+C, but ended with ${signal ?? status}`
  )
}
if (status !== 0 && signal !== 'SIGINT') {
  throw new Error(`Ctrl+C should end the process, not ${signal ?? status}`)
}
console.log('The quick start works')
