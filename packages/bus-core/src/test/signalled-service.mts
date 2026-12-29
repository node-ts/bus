// Runs one of the scenarios below in a process of its own, for the tests to send signals to
import {
  Bus,
  type BusInstance,
  handlerFor,
  InMemoryPersistence,
  InMemoryQueue
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { createRequire } from 'node:module'
import { setTimeout as sleep } from 'node:timers/promises'

const Work = defineCommand('@node-ts/bus-core/signalled-work')<{
  ms: number
}>()

const print = (line: string) => console.log(line)

/**
 * Prints what the bus itself warns about
 */
const printWarnings = (target: string) => ({
  debug: () => undefined,
  trace: () => undefined,
  info: () => undefined,
  warn: (message: string) => {
    if (target === '@node-ts/bus-core:service-bus') {
      print(`warning: ${message}`)
    }
  },
  error: console.error,
  fatal: console.error
})

/**
 * Makes this process outlive a signal it doesn't listen for, as process 1 of a container does
 */
const imitateProcess1 = () => {
  process.kill = () => true
}

/**
 * Keeps the process running from `connect()` until `dispose()`, as a connection to a broker does
 */
class ConnectedQueue extends InMemoryQueue {
  readonly name: string
  readonly connectMs: number
  readonly startMs: number
  /**
   * Resolves once the bus has called `dispose()`
   */
  readonly closed = Promise.withResolvers<void>()
  private connection: NodeJS.Timeout | undefined

  constructor(name: string, { connectMs = 0, startMs = 0 } = {}) {
    super({ receiveTimeoutMs: 50 })
    this.name = name
    this.connectMs = connectMs
    this.startMs = startMs
  }

  async connect() {
    this.connection = setInterval(() => undefined, 60_000)
    if (this.connectMs) {
      print(`${this.name} connecting`)
      await sleep(this.connectMs)
    }
  }

  async start() {
    if (this.startMs) {
      print(`${this.name} starting`)
      await sleep(this.startMs)
    }
  }

  async dispose() {
    clearInterval(this.connection)
    await super.dispose()
    print(`${this.name} disposed`)
    this.closed.resolve()
  }
}

const configure = (
  name = 'bus',
  timings?: ConstructorParameters<typeof ConnectedQueue>[1]
) =>
  Bus.configure()
    .withLogger(printWarnings)
    .withTransport(new ConnectedQueue(name, timings))
    .withHandler(
      handlerFor(Work, async ({ ms }) => {
        print('handling')
        await sleep(ms)
        print('handled')
      })
    )

const configureSender = () =>
  Bus.configure()
    .withLogger(printWarnings)
    .withTransport(new ConnectedQueue('sender'))
    .asSendOnly()

const run = async (bus: BusInstance) => {
  await bus.initialize()
  await bus.start()
  return bus
}

const handle = async (bus: BusInstance, ms: number) => bus.send(Work({ ms }))

const sendAndDispose = async (bus: BusInstance) => {
  await bus.send(Work({ ms: 0 }))
  print('sent')
  await bus.dispose()
}

/**
 * Listens for a signal as an application does
 */
const listen = (
  method: 'on' | 'once',
  signal: NodeJS.Signals,
  onSignal: () => Promise<unknown>
) => {
  // A listener can't be awaited. If it rejects, the process ends with an error, which fails the test.
  process[method](signal, () => void onSignal())
}

const scenarios: Record<string, () => Promise<unknown>> = {
  handling: async () => handle(await run(configure().build()), 1_500),

  'handling forever': async () =>
    handle(await run(configure().build()), 2 ** 30),

  // Something else keeps the process running until SIGUSR2
  'disposed by a signal': async () => {
    const queue = new ConnectedQueue('bus')
    const bus = await run(configure().withTransport(queue).build())
    const running = setInterval(() => undefined, 60_000)
    process.once('SIGUSR2', () => clearInterval(running))
    print('ready')
    await queue.closed.promise
    // The same promise as the signal's, so nothing is left to close after it
    await bus.dispose()
    print('finished')
  },

  // Has a listener of its own, added before or after the bus', and disposes the bus 500 ms later
  ...Object.fromEntries(
    (['on', 'once'] as const).flatMap(method =>
      ['before', 'after'].map(order => [
        `application listens with ${method} ${order} the bus`,
        async () => {
          const bus = configure().build()
          const listenForSignal = () =>
            listen(method, 'SIGTERM', async () => {
              await sleep(500)
              print(`bus ${bus.state}`)
              await sendAndDispose(bus)
            })
          if (order === 'before') {
            listenForSignal()
          }
          await run(bus)
          if (order === 'after') {
            listenForSignal()
          }
          print('ready')
        }
      ])
    )
  ),

  'application stops the bus itself': async () => {
    const bus = configure().build()
    await run(bus)
    listen('on', 'SIGTERM', async () => {
      await bus.stop()
      print('stopped')
      await bus.dispose()
    })
    await handle(bus, 500)
  },

  'application disposes the bus with once': async () => {
    const bus = configure().build()
    await run(bus)
    listen('once', 'SIGINT', async () => bus.dispose())
    await handle(bus, 1_500)
  },

  'application never disposes the bus': async () => {
    process.once('SIGTERM', () => print('heard'))
    await run(configure().build())
    print('ready')
  },

  'application never disposes a bus that has no connections': async () => {
    process.once('SIGTERM', () => print('heard'))
    await run(configure().withTransport(new InMemoryQueue()).build())
    print('ready')
  },

  'application stops the bus after it has stopped': async () => {
    const bus = await run(configure().build())
    listen('on', 'SIGTERM', async () => {
      await sleep(300)
      print(`bus ${bus.state}`)
      await bus.stop()
      await bus.dispose()
    })
    print('ready')
  },

  'application starts the bus again': async () => {
    const bus = await run(configure().build())
    listen('once', 'SIGTERM', async () => {
      await sleep(1_500)
      await bus.start()
      print('started again')
      await handle(bus, 500)
    })
    print('ready')
  },

  connecting: async () => {
    await run(configure('bus', { connectMs: 2 ** 30 }).build())
  },

  'connecting as process 1': async () => {
    imitateProcess1()
    const connecting = ['one', 'two'].map(async name =>
      run(configure(name, { connectMs: 500 }).build())
    )
    await Promise.all(connecting)
    print('start() resolved')
  },

  starting: async () => {
    const bus = configure('bus', { startMs: 500 }).build()
    await run(bus)
    print(`start() resolved`)
  },

  // Arrives before start() is called, but Node.js only calls listeners for it afterwards
  'signalled as it starts': async () => {
    const bus = configure().build()
    await bus.initialize()
    process.kill(process.pid, 'SIGTERM')
    await bus.start()
    print('start() resolved')
  },

  'initialized only': async () => {
    const bus = configure().build()
    await bus.initialize()
    print('ready')
    await sleep(500)
    await bus.start()
    print('start() resolved')
  },

  stopping: async () => {
    const bus = await run(configure().build())
    await handle(bus, 1_000)
    await sleep(200)
    const stopping = bus.stop()
    print('stopping')
    await stopping
  },

  stopped: async () => {
    const bus = await run(configure().build())
    await bus.stop()
    print('ready')
  },

  disposing: async () => {
    const bus = await run(configure().build())
    await handle(bus, 1_000)
    await sleep(200)
    const disposing = bus.dispose()
    print('disposing')
    await disposing
  },

  disposed: async () => {
    const bus = await run(configure().build())
    await bus.dispose()
    print('ready')
    await sleep(2 ** 30)
  },

  'send-only': async () => {
    await configureSender().build().initialize()
    print('ready')
  },

  // Its server may still be answering requests, which send. SIGUSR2 is for the last of them.
  'send-only as process 1': async () => {
    imitateProcess1()
    const bus = configureSender().build()
    await bus.initialize()
    process.once('SIGUSR2', () => void sendAndDispose(bus))
    print('ready')
  },

  'send-only with a listener': async () => {
    const bus = configureSender().build()
    await bus.initialize()
    listen('on', 'SIGTERM', async () => {
      await sleep(200)
      await sendAndDispose(bus)
    })
    print('ready')
  },

  'no signals': async () => {
    const bus = await run(configure().withInterruptSignals([]).build())
    await handle(bus, 2 ** 30)
  },

  'another signal': async () => {
    const configuration = configure().withInterruptSignals(['SIGUSR2'])
    await handle(await run(configuration.build()), 500)
  },

  'several buses': async () => {
    const persistence = Object.assign(new InMemoryPersistence(), {
      dispose: async () => print('persistence disposed')
    })
    const sender = configureSender().withPersistence(persistence).build()
    await sender.initialize()
    await run(configure('idle').withPersistence(persistence).build())
    const busy = configure('busy').withPersistence(persistence).build()
    await handle(await run(busy), 1_000)
  },

  // As when two packages of an application depend on different versions
  'two copies of bus-core': async () => {
    const require = createRequire(import.meta.url)
    Object.keys(require.cache)
      .filter(path => path.includes('/bus-core/dist/'))
      .forEach(path => delete require.cache[path])
    const copy = require('@node-ts/bus-core') as { Bus: typeof Bus }
    if (copy.Bus === Bus) {
      throw new Error('It was not loaded again')
    }
    await run(configure('one').build())
    await run(
      copy.Bus.configure().withTransport(new ConnectedQueue('two')).build()
    )
    print('ready')
  },

  'another bus connecting': async () => {
    await handle(await run(configure('busy').build()), 1_500)
    await sleep(200)
    await run(configure('late', { connectMs: 700 }).build())
    print('start() resolved')
  }
}

await scenarios[process.argv[2]]()
