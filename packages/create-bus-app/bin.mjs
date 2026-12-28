#!/usr/bin/env node
// This file lives outside dist so that package managers can link the bin before the package is
// built, e.g. in this repo's workspace. It checks the version of Node.js before it loads anything
// that an older one can't run.
if (Number(process.versions.node.split('.')[0]) < 24) {
  console.error(
    `@node-ts/bus needs Node.js 24 or later, and this is ${process.versions.node}. Install a newer one from https://nodejs.org and run this again.`
  )
  process.exit(1)
}

const { runCli } = await import('./dist/cli.js')
process.exitCode = await runCli(process.argv.slice(2))
