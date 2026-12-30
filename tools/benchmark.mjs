// Measures the transports and persistences on this machine. Run after `pnpm build` and `docker compose up -d --wait`.
//
//   pnpm bench [--only sqs,postgres] [--quick] [--against <folder>]
//
//   --only      The transports and persistences to measure. azure-service-bus is only measured when it's named, as its
//               emulator needs `docker compose --profile azure-service-bus up -d`.
//   --quick     One short round of each scenario, to check that they work. Its numbers mean nothing.
//   --against   Another checkout, already built, to compare this one with. Rounds of the two take turns.
//
// Every round is a process of its own, with queues, topics and schemas of its own that it removes. After rounds to warm up,
// it prints the median of 5, and the lowest and highest. It fails if a message is lost.
import { execFileSync } from 'node:child_process'
import { arch, cpus, loadavg, platform, totalmem } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { ADDRESSES, PERSISTENCES, TRANSPORTS } from './benchmark/targets.mjs'

const ROOT = join(import.meta.dirname, '..')
const NUM_ROUNDS = 5
const MIN_ROUND_MS = 3_000
/**
 * On SQS, requests are counted, so a round needn't take any time
 */
const SQS_COUNT = 1_000
/**
 * The most messages on the in-memory queue, which gets slower with a longer backlog. A round can then take less time.
 */
const MAX_COUNT_IN_MEMORY = 5_000
const ROUND_TIMEOUT_MS = 300_000
/**
 * The share of the CPUs that can be busy before the numbers are doubtful
 */
const BUSY = 0.25

const SCENARIOS = [
  ...[1, 10, 50].map(concurrency => ({
    name: `Handler does nothing, concurrency ${concurrency}`,
    scenario: 'backlog',
    targets: TRANSPORTS,
    options: { concurrency, measuresSends: concurrency === 50 }
  })),
  {
    name: 'Handler waits 20 ms, concurrency 50',
    scenario: 'backlog',
    targets: TRANSPORTS,
    options: { concurrency: 50, workMs: 20 }
  },
  {
    name: '20 messages/s, concurrency 10',
    scenario: 'latency',
    targets: TRANSPORTS,
    options: { concurrency: 10 },
    // 10 seconds
    count: 200
  },
  {
    name: 'Handler sends a message, concurrency 10',
    scenario: 'sending',
    // Without an outbox it doesn't use the persistence
    targets: { memory: PERSISTENCES.memory },
    options: { concurrency: 10 }
  },
  {
    name: 'Handler sends a message, concurrency 10, withOutbox()',
    scenario: 'sending',
    targets: PERSISTENCES,
    options: { concurrency: 10, outbox: true }
  },
  {
    name: 'Workflow of two messages, concurrency 10, withOutbox()',
    scenario: 'workflow',
    targets: PERSISTENCES,
    options: { concurrency: 10 }
  }
]
const TARGETS = [
  ...new Set([...Object.keys(TRANSPORTS), ...Object.keys(PERSISTENCES)])
]

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    quick: { type: 'boolean', default: false },
    against: { type: 'string' }
  }
})
const targets =
  args.only?.split(',') ?? TARGETS.filter(name => name !== 'azure-service-bus')
const unknown = targets.filter(name => !TARGETS.includes(name))
if (unknown.length) {
  console.error(`Unknown: ${unknown.join(', ')}. Use ${TARGETS.join(', ')}.`)
  process.exit(1)
}
const checkouts = [ROOT, ...(args.against ? [resolve(args.against)] : [])]

/**
 * Runs a command, and returns what it prints, or nothing if it fails
 */
const read = (command, ...parameters) => {
  try {
    return execFileSync(command, parameters, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    }).trim()
  } catch {
    return ''
  }
}

const describeCheckout = root =>
  read('git', '-C', root, 'log', '-1', '--format=%h') +
  (read('git', '-C', root, 'status', '--porcelain') && ' with changes')

/**
 * The image of the container that listens on a target's port, and its digest
 */
const describeImage = target => {
  const { port, protocol } = new URL(ADDRESSES[target])
  const defaultPort = { 'amqp:': 5672, 'http:': 80 }[protocol]
  const image = read(
    'docker',
    'ps',
    '--filter',
    `publish=${port || defaultPort}`,
    '--format',
    '{{.Image}}'
  )
  const digest =
    image &&
    read(
      'docker',
      'image',
      'inspect',
      image,
      '--format',
      '{{index .RepoDigests 0}}'
    ).split('@')[1]
  return `- ${target}: ${image || 'not in a container here'}${digest ? ` (${digest.slice(0, 19)})` : ''}`
}

const runRound = (root, target, { scenario, options }, count) => {
  const output = execFileSync(
    process.execPath,
    [
      join(import.meta.dirname, 'benchmark', 'run-round.mjs'),
      JSON.stringify({ root, target, scenario, options, count })
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
      timeout: ROUND_TIMEOUT_MS
    }
  )
  return JSON.parse(output.trim().split('\n').at(-1))
}

/**
 * Warms up the broker, and finds how many messages keep a round busy for long enough
 */
const findCount = (target, scenario) => {
  const isInMemory = target === 'memory' || scenario.targets === PERSISTENCES
  const maxCount = isInMemory ? MAX_COUNT_IN_MEMORY : Infinity
  let count = 1_000
  for (;;) {
    const { ms } = runRound(ROOT, target, scenario, count)
    if (ms >= MIN_ROUND_MS || count === maxCount) {
      return count
    }
    // Not more than 10 times as many, since a short round is slower
    const factor = Math.min(10, (1.2 * MIN_ROUND_MS) / ms)
    count = Math.min(maxCount, Math.ceil(count * factor))
  }
}

const format = value =>
  value >= 100
    ? Math.round(value).toLocaleString('en')
    : value.toFixed(value >= 10 ? 1 : 2)

const summarize = values => {
  const sorted = values.toSorted((a, b) => a - b)
  return {
    median: sorted[sorted.length >> 1],
    low: sorted[0],
    high: sorted.at(-1)
  }
}

const show = ({ median, low, high }) =>
  `${format(median)} | ${format(low)}–${format(high)}`

const compare = (ours, theirs) => {
  if (ours.low <= theirs.high && theirs.low <= ours.high) {
    return 'no difference found'
  }
  const percent = Math.round((ours.median / theirs.median - 1) * 100)
  return `${percent > 0 ? '+' : ''}${percent}%`
}

const measure = (target, scenario) => {
  if (args.quick) {
    return [[runRound(ROOT, target, scenario, 20)]]
  }
  const count =
    scenario.count ??
    (target === 'sqs' ? SQS_COUNT : findCount(target, scenario))
  const rounds = checkouts.map(() => [])
  if (args.against) {
    runRound(checkouts[1], target, scenario, count)
  }
  for (let round = 0; round < NUM_ROUNDS; round++) {
    checkouts.forEach((root, i) =>
      rounds[i].push(runRound(root, target, scenario, count))
    )
  }
  return rounds
}

const showLoad = () => {
  const [load] = loadavg()
  console.log(`- Load average: ${load.toFixed(1)}`)
  if (load > cpus().length * BUSY) {
    console.warn('- WARNING: this machine is busy, so expect these to be off')
  }
}

console.log(`- ${new Date().toISOString().slice(0, 10)}, commit ${describeCheckout(ROOT)}
- ${cpus()[0].model}, ${cpus().length} threads, ${Math.round(totalmem() / 2 ** 30)} GB, ${platform()} ${arch()}
- Node.js ${process.version}`)
if (args.against) {
  console.log(`- Against ${describeCheckout(checkouts[1])}`)
}
targets
  .filter(target => ADDRESSES[target])
  .forEach(target => console.log(describeImage(target)))
showLoad()
console.log(`
| On | Scenario | Measured | Median | Range |${args.against ? ' Against, median | Range | Difference |' : ''}
| --- | --- | --- | --- | --- |${args.against ? ' --- | --- | --- |' : ''}`)

let failed = false
for (const target of targets) {
  for (const scenario of SCENARIOS.filter(s => s.targets[target])) {
    // Nothing that LocalStack takes time for says how long SQS does
    if (target === 'sqs' && scenario.scenario === 'latency') {
      continue
    }
    try {
      const results = measure(target, scenario)
      for (const name of Object.keys(results[0][0].measured)) {
        const [ours, theirs] = results.map(rounds =>
          summarize(rounds.map(({ measured }) => measured[name]))
        )
        console.log(
          `| ${target} | ${scenario.name} | ${name} | ${show(ours)} |${theirs ? ` ${show(theirs)} | ${compare(ours, theirs)} |` : ''}`
        )
      }
    } catch (error) {
      failed = true
      // What the round printed is above
      console.error(
        `${target}: ${scenario.name} failed (${error.code ?? `exit code ${error.status}`})`
      )
    }
  }
}
console.log()
showLoad()

if (failed) {
  process.exit(1)
}
