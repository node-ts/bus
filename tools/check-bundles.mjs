// Checks that the packages work once esbuild has bundled them, as docs/guide/bundling.md says. Run after `pnpm build`.
//
// The packages are CommonJS. esbuild can't turn a `require()` of a Node.js built-in into an import, so in an ES module
// bundle it throws `Dynamic require of "x" is not supported` at startup. bus-core has none (see its
// src/util/node-builtins.ts), so it needs no options. Most drivers do, so their bundles need the banner. The AWS
// SDK has an ES module build without any, so bus-sqs has none either.
import { build } from 'esbuild'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROOT = join(import.meta.dirname, '..')
// The docs depend on every package and its driver
const NODE_MODULES = join(ROOT, 'docs', 'node_modules')

const BANNER =
  "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
// Optional dependencies of NestJS, which it only loads if the application uses them
const NEST_OPTIONAL = [
  '@nestjs/microservices',
  '@nestjs/platform-express',
  '@nestjs/websockets',
  'class-transformer',
  'class-validator'
]

const esm = { format: 'esm', outExtension: { '.js': '.mjs' } }
const esmWithBanner = { ...esm, banner: { js: BANNER } }
const cjs = { format: 'cjs', outExtension: { '.js': '.cjs' } }

const BUNDLES = [
  ['a small bus as ESM', 'small-bus', esm],
  ['a small bus as CommonJS', 'small-bus', cjs],
  [
    'the SQS packages as ESM without a banner',
    'sqs-lambda',
    { ...esm, mainFields: ['module', 'main'] }
  ],
  [
    'the Google Cloud Pub/Sub transport as ESM',
    'google-pubsub',
    // google-gax reads __dirname as it loads
    { ...esmWithBanner, define: { __dirname: 'import.meta.dirname' } }
  ],
  // But the one above
  ['every package as ESM', 'every-package', esmWithBanner],
  ['every package as CommonJS', 'every-package', cjs],
  [
    'every package but bus-core as ESM',
    'every-package',
    esmWithBanner,
    ['@node-ts/bus-core']
  ],
  [
    'every package but bus-core as CommonJS',
    'every-package',
    cjs,
    ['@node-ts/bus-core']
  ]
]

let failed = false
for (const [name, entry, options, external = []] of BUNDLES) {
  // A bundle that should hold everything runs where nothing it left out can be found
  const outdir = mkdtempSync(
    join(external.length ? NODE_MODULES : tmpdir(), '.bundle-')
  )
  try {
    await build({
      ...options,
      entryPoints: [join(import.meta.dirname, 'bundles', `${entry}.mjs`)],
      bundle: true,
      platform: 'node',
      nodePaths: [NODE_MODULES],
      external: [...external, ...NEST_OPTIONAL],
      outdir
    })
    const file = join(outdir, `${entry}${options.outExtension['.js']}`)
    execFileSync(process.execPath, [file], {
      cwd: outdir,
      encoding: 'utf8',
      stdio: 'pipe',
      timeout: 60_000
    })
    console.log(`Bundled and ran ${name}`)
  } catch (error) {
    failed = true
    console.error(`Bundling ${name} failed: ${error.message}`)
  } finally {
    rmSync(outdir, { recursive: true, force: true })
  }
}

if (failed) {
  process.exit(1)
}
