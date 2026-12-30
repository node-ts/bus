// Serves the published packages of this branch the way npm does, so that apps can be tested with them as they are. Run
// after `pnpm build`.
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const PACKAGES_DIR = join(import.meta.dirname, '..', 'packages')

/**
 * Packs the published packages, as `pnpm publish` would
 * @returns the manifest and content of each, by name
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
    packed.set(manifest.name, { manifest, content: readFileSync(tarball) })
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
