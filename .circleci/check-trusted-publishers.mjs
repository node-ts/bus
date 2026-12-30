#!/usr/bin/env node
// Checks that npm trusts this job to publish every package whose version isn't
// on npm yet. The CircleCI deploy job runs it just before `changeset publish`,
// so that a wrong, missing or expired trusted publisher fails the job before
// anything is published, and says how to fix it: `pnpm publish` skips a failed
// token exchange, and `changeset publish` hides the warning about it.
//
// For each package it does what `pnpm publish` does, exchange the CircleCI OIDC
// token for a token that can publish that package, and throws the result away.
// Neither token is ever printed.
//
// Env: NPM_ID_TOKEN (from `circleci run oidc get`), NPM_REGISTRY (optional).

import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PACKAGES_DIR = fileURLToPath(new URL('../packages/', import.meta.url))
const REGISTRY = process.env.NPM_REGISTRY || 'https://registry.npmjs.org'
const TIMEOUT_MS = 30_000
// What npm compares with a package's trusted publisher, and the option of `npm trust circleci` that sets it
const TRUSTED_CLAIMS = {
  'oidc.circleci.com/org-id': '--org-id',
  'oidc.circleci.com/project-id': '--project-id',
  'oidc.circleci.com/pipeline-definition-id': '--pipeline-definition-id',
  'oidc.circleci.com/vcs-origin': '--vcs-origin'
}

const request = (path, init = {}) =>
  fetch(new URL(path, REGISTRY), {
    ...init,
    signal: AbortSignal.timeout(TIMEOUT_MS)
  })

const escapeName = name => name.replace('/', '%2f')

const readPackages = async () => {
  const packages = []
  for (const dir of await readdir(PACKAGES_DIR)) {
    let packageJson
    try {
      packageJson = JSON.parse(
        await readFile(join(PACKAGES_DIR, dir, 'package.json'), 'utf8')
      )
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        continue
      }
      throw error
    }
    if (!packageJson.private) {
      packages.push({ name: packageJson.name, version: packageJson.version })
    }
  }
  return packages
}

const isPublished = async ({ name, version }) => {
  const response = await request(`/${escapeName(name)}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' }
  })
  if (response.status === 404) {
    return false
  }
  if (!response.ok) {
    throw new Error(`npm answered ${response.status} when asked for ${name}`)
  }
  return version in (await response.json()).versions
}

/**
 * Returns why npm doesn't let this job publish the package, or undefined when
 * it does.
 */
const refusal = async (name, idToken) => {
  const response = await request(
    `/-/npm/v1/oidc/token/exchange/package/${escapeName(name)}`,
    { method: 'POST', headers: { authorization: `Bearer ${idToken}` } }
  )
  const body = await response.json().catch(() => undefined)
  if (response.ok && body?.token) {
    return undefined
  }
  return `${response.status} ${body?.message ?? 'with no reason'}`
}

const readClaims = idToken => {
  try {
    return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url'))
  } catch {
    throw new Error(
      'NPM_ID_TOKEN is not an OIDC token. Set it with `circleci run oidc get`, as the deploy job does.'
    )
  }
}

const main = async () => {
  const unpublished = []
  for (const candidate of await readPackages()) {
    if (!(await isPublished(candidate))) {
      unpublished.push(candidate)
    }
  }
  if (!unpublished.length) {
    console.log('Every package version is already on npm')
    return
  }

  const idToken = process.env.NPM_ID_TOKEN
  if (!idToken) {
    throw new Error(
      'NPM_ID_TOKEN is not set, so `circleci run oidc get` returned nothing'
    )
  }
  const claims = readClaims(idToken)

  const refused = []
  for (const { name, version } of unpublished) {
    const reason = await refusal(name, idToken)
    console.log(
      reason
        ? `${name}@${version}: npm refused this job (${reason})`
        : `${name}@${version}: npm trusts this job`
    )
    if (reason) {
      refused.push(name)
    }
  }
  if (!refused.length) {
    return
  }

  const options = Object.entries(TRUSTED_CLAIMS).map(
    ([claim, option]) => `${option} ${claims[claim] ?? '(not in the token)'}`
  )
  console.error(
    [
      '',
      `Nothing was published, because npm doesn't trust this job to publish ${refused.join(', ')}.`,
      '',
      "Each needs a trusted publisher with exactly these values, which are this job's:",
      ...options.map(option => `  ${option}`),
      '',
      'One that has them expired if it was not used within 2 days of being created: revoke it and create it again.',
      'A package that was never on npm needs a first version published by hand.',
      ...(String(claims['oidc.circleci.com/ssh-rerun']) === 'true'
        ? [
            'npm also refuses every job that was rerun with SSH, as this one was.'
          ]
        : []),
      '',
      'See "Trusted publishing" in CONTRIBUTING.md. Then use "Rerun workflow from failed" in CircleCI.'
    ].join('\n')
  )
  process.exitCode = 1
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
