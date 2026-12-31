// Serves the published packages of this branch the way npm does, so that apps can be tested with them as they are. Run
// after `pnpm build`.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
const PACKAGES_DIR = join(ROOT, 'packages')

/**
 * Whether a changeset releases a new major of a package
 */
const hasPendingMajor = name =>
  readdirSync(join(ROOT, '.changeset'))
    .filter(file => file.endsWith('.md'))
    .some(file =>
      new RegExp(`^['"]?${RegExp.escape(name)}['"]?: major$`, 'm').test(
        readFileSync(join(ROOT, '.changeset', file), 'utf8')
      )
    )

/**
 * Makes a copy of a packed package as its next major, for the examples that need what hasn't been released yet. Only the
 * maintainer changes the version in the repo.
 */
const packNextMajor = ({ manifest, tarball }, directory) => {
  const version = `${Number(manifest.version.split('.')[0]) + 1}.0.0`
  const next = { ...manifest, version }
  const copy = join(directory, `next-${manifest.name.replace('/', '-')}`)
  mkdirSync(copy)
  execFileSync('tar', ['-xzf', tarball, '-C', copy])
  writeFileSync(
    join(copy, 'package', 'package.json'),
    JSON.stringify(next, undefined, 2)
  )
  execFileSync('tar', ['-czf', `${copy}.tgz`, '-C', copy, 'package'])
  return { manifest: next, content: readFileSync(`${copy}.tgz`) }
}

/**
 * Packs the published packages, as `pnpm publish` would
 * @returns the manifest and content of each version, by name
 */
const packPackages = directory => {
  const packed = new Map()
  for (const entry of readdirSync(PACKAGES_DIR)) {
    const dir = join(PACKAGES_DIR, entry)
    if (JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).private) {
      continue
    }
    const tarball = join(directory, `${entry}.tgz`)
    execFileSync('pnpm', ['pack', '--out', tarball], { cwd: dir })
    const manifest = JSON.parse(
      execFileSync('tar', ['-xzOf', tarball, 'package/package.json'], {
        encoding: 'utf8'
      })
    )
    const versions = [{ manifest, content: readFileSync(tarball) }]
    if (hasPendingMajor(manifest.name)) {
      // As well as the version it has, which the other packages accept
      versions.push(packNextMajor({ manifest, tarball }, directory))
    }
    packed.set(manifest.name, versions)
  }
  return packed
}

/**
 * Packs the packages, and serves them the way the npm registry does
 * @param reachableFromDocker whether images are built from what's installed from it
 * @returns the environment for npm to use it, and a function that closes it
 */
export const startRegistry = async ({ reachableFromDocker }) => {
  const workDir = mkdtempSync(join(tmpdir(), 'local-registry-'))
  const packages = packPackages(workDir)
  // Docker builds install from the URLs in package-lock.json, so it has to be
  // an address that they can reach too
  const host = reachableFromDocker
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
    // `@node-ts/ddd` lists the versions, and `@node-ts/ddd/1.0.0.tgz` is one of them
    const [, name, version] = /^(.+?)(?:\/([^/]+)\.tgz)?$/.exec(path) ?? []
    const versions = packages.get(name)
    const found = versions?.find(({ manifest }) => manifest.version === version)
    if (!versions || (version && !found)) {
      response.writeHead(404).end()
    } else if (found) {
      response.end(found.content)
    } else {
      response.end(
        JSON.stringify({
          name,
          'dist-tags': { latest: versions[0].manifest.version },
          versions: Object.fromEntries(
            versions.map(({ manifest, content }) => {
              const integrity = `sha512-${createHash('sha512').update(content).digest('base64')}`
              const tarball = `${url}/${name}/${manifest.version}.tgz`
              return [
                manifest.version,
                { ...manifest, dist: { tarball, integrity } }
              ]
            })
          )
        })
      )
    }
  })
  await new Promise(resolve => server.listen(0, host, resolve))
  url = `http://${host}:${server.address().port}`
  return {
    env: {
      ...process.env,
      'npm_config_@node-ts:registry': url,
      // Not the user's own, which would keep these packages
      npm_config_cache: join(workDir, 'npm-cache'),
      npm_config_prefer_offline: 'true',
      npm_config_yes: 'true'
    },
    close: () => {
      server.close()
      rmSync(workDir, { recursive: true, force: true })
    }
  }
}

/**
 * Long enough for the slowest command, which downloads images
 */
const COMMAND_TIMEOUT_MS = 10 * 60_000

/**
 * Runs a command to its end, showing its output only if it fails or takes more than 10 minutes
 */
export const run = (command, args, { cwd, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env })
    let output = ''
    const fail = reason => {
      clearTimeout(timeout)
      reject(new Error(`${command} ${args.join(' ')} ${reason}:\n${output}`))
    }
    const timeout = setTimeout(() => {
      // Not waiting for it to close, since what it started can keep its output open
      child.kill('SIGKILL')
      child.stdout.destroy()
      child.stderr.destroy()
      fail('took more than 10 minutes')
    }, COMMAND_TIMEOUT_MS)
    child.stdout.on('data', data => (output += data))
    child.stderr.on('data', data => (output += data))
    child.on('error', error => {
      clearTimeout(timeout)
      reject(error)
    })
    child.on('close', code => {
      if (code === 0) {
        clearTimeout(timeout)
        resolve(output)
      } else {
        fail(`exited ${code}`)
      }
    })
  })
