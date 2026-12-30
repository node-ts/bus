// One round of a scenario, in a process of its own: node run-round.mjs '<json>'. The last line it prints has how long the
// round took and what it measured, as JSON. It fails if a message is lost.
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { PERSISTENCES, TRANSPORTS } from './targets.mjs'

const { root, target, scenario, count, options } = JSON.parse(process.argv[2])
// The docs depend on every package and its driver
const load = createRequire(join(root, 'docs', 'package.json'))
const { Bus, defineWorkflow, handlerFor, WorkflowState } =
  load('@node-ts/bus-core')
const { defineCommand } = load('@node-ts/bus-messages')

const id = `bench-${process.pid}-${Date.now().toString(36)}`
/**
 * How long nothing can arrive for before the messages that are missing are taken to be lost
 */
const LOST_AFTER_MS = 40_000
const SENT_AT_ONCE = 100

const complain = (message, context) =>
  console.error(message, context?.error?.message ?? '')
const LOGGER = {
  debug: () => undefined,
  trace: () => undefined,
  info: () => undefined,
  warn: complain,
  error: complain,
  fatal: complain
}

/**
 * Keeps track of which messages have arrived. A broker can deliver one twice.
 */
const createArrivals = () => {
  const { promise, resolve, reject } = Promise.withResolvers()
  const arrived = new Set()
  const giveUp = setTimeout(
    () => reject(new Error(`${count - arrived.size} of ${count} were lost`)),
    LOST_AFTER_MS
  )
  return {
    all: promise,
    add: i => {
      arrived.add(i)
      giveUp.refresh()
      if (arrived.size === count) {
        clearTimeout(giveUp)
        resolve()
      }
    }
  }
}

const sendAll = async (bus, message) => {
  for (let first = 0; first < count; first += SENT_AT_ONCE) {
    const size = Math.min(SENT_AT_ONCE, count - first)
    await Promise.all(
      Array.from({ length: size }, (_, i) =>
        bus.send(message({ i: first + i }))
      )
    )
  }
}

const perSecond = ms => (count / ms) * 1000

const percentile = (values, fraction) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * fraction) - 1]

/**
 * Runs a bus until all messages have arrived, and removes what it made
 * @param configure registers the handlers on the bus' configuration
 * @param measure sends the messages, starts the bus and waits for `arrivals.all`
 */
const withBus = async (configure, { remove, ...adapter }, measure) => {
  const configuration = Bus.configure()
    .withLogger(() => LOGGER)
    // It sends nothing that it doesn't handle
    .withSentMessages()
    .withConcurrency(options.concurrency)
  if (adapter.transport) {
    configuration.withTransport(adapter.transport)
  }
  if (adapter.persistence) {
    configuration.withPersistence(adapter.persistence)
  }
  const bus = configure(configuration).build()
  const plans = await bus.provision()
  try {
    await bus.initialize()
    return await measure(bus)
  } finally {
    await bus.dispose()
    await remove(plans)
  }
}

const SCENARIOS = {
  /**
   * Sends messages while the bus is stopped, and then handles them
   */
  backlog: async () => {
    const message = defineCommand(`${id}/message`)()
    const arrivals = createArrivals()
    const adapter = TRANSPORTS[target](load, id)
    const { requests } = adapter
    return withBus(
      configuration =>
        configuration.withHandler(
          handlerFor(message, async ({ i }) => {
            if (options.workMs) {
              await sleep(options.workMs)
            }
            arrivals.add(i)
          })
        ),
      adapter,
      async bus => {
        const sendingAt = performance.now()
        await sendAll(bus, message)
        const startedAt = performance.now()
        await bus.start()
        await arrivals.all
        const ms = performance.now() - startedAt
        if (!requests) {
          return {
            ms,
            measured: {
              'messages handled/s': perSecond(ms),
              ...(options.measuresSends && {
                'messages sent/s, 100 at once': perSecond(startedAt - sendingAt)
              })
            }
          }
        }
        // LocalStack isn't SQS, so how long it takes says nothing. How many requests are made does.
        const receives = requests.ReceiveMessage
        await bus.stop()
        const { Publish = 0, PublishBatch = 0 } = requests
        const { DeleteMessage = 0, DeleteMessageBatch = 0 } = requests
        return {
          ms,
          measured: {
            ...(options.measuresSends && {
              'publishes for each message, 100 at once':
                (Publish + PublishBatch) / count
            }),
            'receives for each message': receives / count,
            'deletes for each message':
              (DeleteMessage + DeleteMessageBatch) / count
          }
        }
      }
    )
  },

  /**
   * Sends a message every 50 ms to a bus that has nothing else to do
   */
  latency: async () => {
    const message = defineCommand(`${id}/message`)()
    const arrivals = createArrivals()
    const sentAt = []
    const latencies = []
    return withBus(
      configuration =>
        configuration.withHandler(
          handlerFor(message, ({ i }) => {
            latencies.push(performance.now() - sentAt[i])
            arrivals.add(i)
          })
        ),
      TRANSPORTS[target](load, id),
      async bus => {
        await bus.start()
        await sleep(500)
        for (let i = 0; i < count; i++) {
          sentAt[i] = performance.now()
          await bus.send(message({ i }))
          await sleep(Math.max(0, 50 - (performance.now() - sentAt[i])))
        }
        await arrivals.all
        return {
          measured: {
            'ms from send to handler, p50': percentile(latencies, 0.5),
            'ms from send to handler, p99': percentile(latencies, 0.99)
          }
        }
      }
    )
  },

  /**
   * Handles messages whose handler sends another one, on the in-memory queue
   */
  sending: async () => {
    const message = defineCommand(`${id}/message`)()
    const next = defineCommand(`${id}/next`)()
    const arrivals = createArrivals()
    return withBus(
      configuration => {
        if (options.outbox) {
          configuration.withOutbox()
        }
        return configuration
          .withHandler(
            handlerFor(message, async ({ i }, _attributes, ctx) =>
              ctx.send(next({ i }))
            )
          )
          .withHandler(handlerFor(next, ({ i }) => arrivals.add(i)))
      },
      PERSISTENCES[target](load, id),
      async bus => {
        await sendAll(bus, message)
        const startedAt = performance.now()
        await bus.start()
        await arrivals.all
        const ms = performance.now() - startedAt
        return { ms, measured: { 'messages handled/s': perSecond(ms) } }
      }
    )
  },

  /**
   * Runs workflows that send a message to themselves and then complete, on the in-memory queue
   */
  workflow: async () => {
    const begin = defineCommand(`${id}/begin`)()
    const finish = defineCommand(`${id}/finish`)()
    const arrivals = createArrivals()
    class BenchmarkState extends WorkflowState {
      $name = `${id}/state`
      i = 0
    }
    const workflow = defineWorkflow(BenchmarkState)
      .startedBy(begin, async ({ i }, _state, ctx) => {
        await ctx.send(finish({ i }))
        return { i }
      })
      .when(finish, (_message, { i }, ctx) => {
        arrivals.add(i)
        return ctx.complete()
      })
    return withBus(
      configuration => configuration.withOutbox().withWorkflow(workflow),
      PERSISTENCES[target](load, id),
      async bus => {
        await sendAll(bus, begin)
        const startedAt = performance.now()
        await bus.start()
        await arrivals.all
        const ms = performance.now() - startedAt
        return { ms, measured: { 'workflows/s': perSecond(ms) } }
      }
    )
  }
}

console.log(JSON.stringify(await SCENARIOS[scenario]()))
// A driver can keep the process running for a while
process.exit()
