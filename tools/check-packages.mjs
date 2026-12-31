// Checks what each published package ships. Run after `pnpm build`.
//
// For every package with an `exports` map it:
// - checks the ESM entry (dist/index.mjs) exposes the same values as the CJS
//   build (dist/index.js). The ESM entry re-exports the CJS build, so a missing
//   or different export means Node couldn't detect it in the CJS output.
// - packs the package and runs publint and arethetypeswrong on the tarball.
//
// A published package with no `exports`, such as a command line like
// create-bus-app, is packed and checked with publint only.
//
// It unpacks the packages with an `exports` map and type checks
// tools/types/exact-optional.ts against them, an application with `strict` and
// `exactOptionalPropertyTypes`, without `skipLibCheck`. Errors in the
// declarations of other people's packages are ignored.
//
// It installs @node-ts/ddd in an empty application, without the bus or any other
// package, and type checks and runs tools/types/ddd-alone.mts there.
//
// It also checks that create-bus-app is on the newest major of the packages it
// puts in new services. Changesets doesn't release a package for its
// devDependencies, so without a changeset of its own it stays behind.
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..')
const PACKAGES_DIR = join(ROOT, 'packages')
const BIN = join(ROOT, 'node_modules', '.bin')

const require = createRequire(import.meta.url)
const packDir = mkdtempSync(join(tmpdir(), 'node-ts-bus-pack-'))
// An application that installed the packages
const appDir = mkdtempSync(join(tmpdir(), 'node-ts-bus-app-'))
const failures = []

const run = (command, args, cwd) =>
  execFileSync(command, args, { cwd, encoding: 'utf8', stdio: 'pipe' })

const checkEsmMatchesCjs = async (name, dir) => {
  const cjs = require(join(dir, 'dist', 'index.js'))
  const esm = await import(pathToFileURL(join(dir, 'dist', 'index.mjs')).href)
  const keys = Object.keys(cjs).filter(key => key !== 'default')
  const mismatched = keys.filter(key => esm[key] !== cjs[key])
  if (mismatched.length) {
    failures.push(`${name}: ESM entry is missing ${mismatched.join(', ')}`)
  }
}

const checkTarball = (name, dir, tools) => {
  const before = new Set(readdirSync(packDir))
  run('pnpm', ['pack', '--pack-destination', packDir], dir)
  const tarball = readdirSync(packDir).find(file => !before.has(file))
  const tarballPath = join(packDir, tarball)
  const checks = {
    publint: ['run', tarballPath, '--strict'],
    attw: ['--pack', tarballPath, '--format', 'ascii']
  }
  for (const tool of tools) {
    const args = checks[tool]
    try {
      run(join(BIN, tool), args, dir)
    } catch (error) {
      failures.push(`${name}: ${tool} failed\n${error.stdout}${error.stderr}`)
    }
  }
  return tarballPath
}

// Links a dependency of a package in the repo to where `from` would have it installed
const link = (dependency, packageDir, from) => {
  const source = join(packageDir, 'node_modules', dependency)
  const target = join(from, 'node_modules', dependency)
  if (existsSync(source) && !existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(source, target, 'dir')
  }
}

// Installs a packed package in the application, with the repo's copies of the other packages it needs
const install = (manifest, packageDir, tarballPath) => {
  const installDir = join(appDir, 'node_modules', manifest.name)
  mkdirSync(installDir, { recursive: true })
  run('tar', ['-xzf', tarballPath, '-C', installDir, '--strip-components=1'])
  const dependencies = Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.devDependencies
  }).filter(dependency => !dependency.startsWith('@node-ts/'))
  for (const dependency of dependencies) {
    link(dependency, packageDir, installDir)
  }
}

const checkExactOptional = () => {
  // What the application installs itself
  for (const dependency of [
    '@types/node',
    '@types/jest',
    '@types/aws-lambda',
    '@types/pg',
    '@aws-sdk/client-sns',
    '@aws-sdk/client-sqs',
    '@azure/service-bus',
    '@google-cloud/pubsub',
    'mongodb',
    'mysql2',
    'pg'
  ]) {
    link(dependency, join(ROOT, 'docs'), appDir)
  }
  cpSync(
    join(ROOT, 'tools', 'types', 'exact-optional.ts'),
    join(appDir, 'app.ts')
  )
  writeFileSync(
    join(appDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        exactOptionalPropertyTypes: true,
        skipLibCheck: false,
        noEmit: true,
        module: 'node20',
        target: 'es2024',
        types: ['node', 'jest']
      },
      files: ['app.ts']
    })
  )
  try {
    run(join(BIN, 'tsc'), ['--pretty', 'false'], appDir)
  } catch (error) {
    // Lines that are indented continue the error above them
    const errors = error.stdout.split(/\n(?=\S)/)
    const ours = errors.filter(
      line => !/^\S*node_modules\/(?!@node-ts\/)/.test(line)
    )
    console.log(
      errors
        .filter(line => !ours.includes(line))
        .map(line => line.slice(0, 400))
        .join('\n')
    )
    if (ours.length) {
      failures.push(`exactOptionalPropertyTypes:\n${ours.join('\n')}`)
    }
  }
}

const checkDddAlone = tarballPath => {
  const aloneDir = mkdtempSync(join(tmpdir(), 'node-ts-ddd-app-'))
  try {
    const installDir = join(aloneDir, 'node_modules', '@node-ts', 'ddd')
    mkdirSync(installDir, { recursive: true })
    run('tar', ['-xzf', tarballPath, '-C', installDir, '--strip-components=1'])
    cpSync(
      join(ROOT, 'tools', 'types', 'ddd-alone.mts'),
      join(aloneDir, 'app.mts')
    )
    const options =
      '--noEmit --strict --skipLibCheck false --module node20 --target es2024'
    run(
      join(BIN, 'tsc'),
      ['--pretty', 'false', ...options.split(' '), 'app.mts'],
      aloneDir
    )
    run('node', ['app.mts'], aloneDir)
  } catch (error) {
    failures.push(
      `@node-ts/ddd on its own:\n${error.stdout ?? error}${error.stderr ?? ''}`
    )
  } finally {
    rmSync(aloneDir, { recursive: true, force: true })
  }
}

const checkCreateBusAppMajor = () => {
  const read = entry =>
    JSON.parse(readFileSync(join(PACKAGES_DIR, entry, 'package.json'), 'utf8'))
  const majorOf = ({ version }) => Number(version.split('.')[0])
  const createBusApp = read('create-bus-app')
  if (createBusApp.version === '0.0.0') {
    return // Not released yet
  }
  const ahead = readdirSync(PACKAGES_DIR)
    .map(read)
    .filter(
      manifest =>
        manifest.name in createBusApp.devDependencies &&
        majorOf(manifest) > majorOf(createBusApp)
    )
  if (ahead.length) {
    failures.push(
      `${createBusApp.name} is still ${createBusApp.version}, so new services wouldn't get ${ahead.map(({ name, version }) => `${name} ${version}`).join(', ')}. Add a major changeset for it, and run \`changeset version\` again from master.`
    )
  }
}

try {
  checkCreateBusAppMajor()
  for (const entry of readdirSync(PACKAGES_DIR)) {
    const dir = join(PACKAGES_DIR, entry)
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    if (manifest.private) {
      continue
    }
    if (manifest.exports) {
      await checkEsmMatchesCjs(manifest.name, dir)
      const tarball = checkTarball(manifest.name, dir, ['publint', 'attw'])
      install(manifest, dir, tarball)
      if (manifest.name === '@node-ts/ddd') {
        checkDddAlone(tarball)
      }
    } else {
      checkTarball(manifest.name, dir, ['publint'])
    }
    console.log(`Checked ${manifest.name}`)
  }
  checkExactOptional()
  console.log('Checked an application with exactOptionalPropertyTypes')
} finally {
  rmSync(packDir, { recursive: true, force: true })
  rmSync(appDir, { recursive: true, force: true })
}

if (failures.length) {
  console.error(failures.join('\n\n'))
  process.exit(1)
}
