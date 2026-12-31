import {
  Bus,
  BusConfiguration,
  BusInstance,
  deadLetter,
  handlerFor,
  ResourcesNotProvisioned,
  retry,
  sleep,
  Transport
} from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import { silentLogger, UnreliableServer } from '@node-ts/bus-test'
import { execFileSync } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { NatsTransport } from './nats-transport'
import { NatsTransportConfiguration } from './nats-transport-configuration'
import { NATS_URL, TestServer } from './test'

jest.setTimeout(60_000)

const Ping = defineCommand('@node-ts/bus-nats/settling-ping')<{
  value: string
}>()
const Pong = defineEvent('@node-ts/bus-nats/settling-pong')()

describe('NatsTransport settling', () => {
  const server = new TestServer()
  const { prefix } = server

  beforeAll(async () => server.connect())
  afterAll(async () => server.close())

  const configure = (
    queueName: string,
    options: Partial<NatsTransportConfiguration> = {}
  ): BusConfiguration =>
    Bus.configure()
      .withLogger(() => silentLogger)
      .withTransport(
        new NatsTransport({
          queueName,
          prefix,
          connection: { servers: NATS_URL },
          ...options
        })
      )

  const start = async (configured: BusConfiguration): Promise<BusInstance> => {
    const bus = configured.build()
    await bus.provision()
    await bus.initialize()
    await bus.start()
    return bus
  }

  /**
   * Has NATS forget at once which messages it has stored, so that nothing depends on it dropping a second copy
   */
  const forgetDuplicates = async (queueName: string) => {
    const [stream] = await server.jsm.streams
      .names(`${prefix}.queue.${queueName}`)
      .next()
    await server.jsm.streams.update(stream, { duplicate_window: 100_000_000 })
  }

  describe('when a handler outlasts the lease of its message, then fails', () => {
    const LEASE_MS = 1_000
    const LIMIT = 4
    const deliveries: { failed?: number; abandoned?: number }[] = []
    let buses: BusInstance[]
    let deadLetters: unknown[]

    beforeAll(async () => {
      const queueName = 'outlasting'
      const create = () =>
        configure(queueName, { ackWaitMs: LEASE_MS })
          .withConcurrency(20)
          .withMaxLeaseRenewal(LEASE_MS)
          .withAbandonedMessageLimit(LIMIT)
          .withRecoverability(() => retry(0))
          .withMiddleware({
            incoming: async ({ transportMessage }, next) => {
              deliveries.push({
                failed: transportMessage.failedAttempts,
                abandoned: transportMessage.abandonedDeliveries
              })
              await next()
            }
          })
          .withHandler(
            handlerFor(Ping, async () => {
              await sleep(3.5 * LEASE_MS)
              throw new Error('fails')
            })
          )
      buses = [await start(create())]
      await forgetDuplicates(queueName)
      buses.push(await start(create()))
      await buses[0].send(Ping({ value: 'outlasting' }))
      deadLetters = await server.takeDeadLetters(queueName)
      // Until the last handlers have failed, and what they'd have put back would have arrived
      await sleep(5 * LEASE_MS)
    })

    afterAll(async () => Promise.all(buses.map(async bus => bus.dispose())))

    it('should not add to its deliveries, however many instances there are', () => {
      expect(deliveries).toEqual(
        Array.from({ length: LIMIT }, (_, abandoned) => ({
          failed: 0,
          abandoned
        }))
      )
    })

    it('should dead-letter it once', () => {
      expect(deadLetters).toHaveLength(1)
    })
  })

  describe('when a handler keeps the process busy for longer than the lease of a message that is on its way', () => {
    const LEASE_MS = 1_000
    const deliveries: Record<number, number> = {}
    let wasBusy = false
    let bus: BusInstance

    beforeAll(async () => {
      const queueName = 'busy'
      const { hostname, port } = new URL(NATS_URL)
      const body = JSON.stringify(Ping({ value: 'fails' }))
      const commands = `CONNECT {}\r\nPUB ${prefix}.queue.${queueName} ${body.length}\r\n${body}\r\nPING\r\n`
      const script = `const s = require('node:net').connect(${port || 4222}, '${hostname}'); s.write(${JSON.stringify(commands)}); s.on('data', d => String(d).includes('PONG') && s.end())`
      const events = new EventEmitter()
      bus = await start(
        configure(queueName, { ackWaitMs: LEASE_MS })
          .withConcurrency(4)
          .withRecoverability(() => retry(0))
          .withMiddleware({
            incoming: async ({ message, transportMessage }, next) => {
              const failedAttempts = transportMessage.failedAttempts!
              if ((message as ReturnType<typeof Ping>).value === 'fails') {
                deliveries[failedAttempts] =
                  (deliveries[failedAttempts] ?? 0) + 1
              }
              await next()
            }
          })
          .withHandler(
            handlerFor(Ping, async ({ value }) => {
              if (value === 'busy') {
                if (wasBusy) {
                  // Its own lease ended too
                  return
                }
                wasBusy = true
                // It's sent while nothing can be read, and delivered to one read after the other
                execFileSync(process.execPath, ['-e', script])
                Atomics.wait(
                  new Int32Array(new SharedArrayBuffer(4)),
                  0,
                  0,
                  2.5 * LEASE_MS
                )
                return
              }
              if (!deliveries[1]) {
                // So that they don't all fail at the same time
                await sleep(200 * deliveries[0])
                throw new Error('fails')
              }
              events.emit('retried')
            })
          )
      )
      await forgetDuplicates(queueName)
      const retried = once(events, 'retried')
      await bus.send(Ping({ value: 'busy' }))
      await retried
      await sleep(2 * LEASE_MS)
    })

    afterAll(async () => bus.dispose())

    it('should retry it once, however often it was delivered', () => {
      expect(deliveries[0]).toBeGreaterThan(1)
      expect(deliveries[1]).toEqual(1)
    })
  })

  describe('when a message fails while its connection is lost for longer than its lease', () => {
    const LEASE_MS = 1_000
    const received: string[] = []
    let buses: BusInstance[]
    let proxy: UnreliableServer
    let left: number

    beforeAll(async () => {
      const queueName = 'lost-connection'
      const events = new EventEmitter()
      const { hostname, port } = new URL(NATS_URL)
      proxy = new UnreliableServer({ host: hostname, port: Number(port) })
      const address = await proxy.listen()
      const create = (instance: string, servers: string) =>
        configure(queueName, {
          ackWaitMs: LEASE_MS,
          connection: { servers, ignoreClusterUpdates: true }
        })
          .withRecoverability(() => retry(0))
          .withHandler(
            handlerFor(Ping, async () => {
              received.push(instance)
              if (instance === 'cut off') {
                proxy.mode = 'down'
                proxy.drop()
                throw new Error('fails')
              }
              events.emit('handled')
            })
          )
      const cutOff = await start(
        create('cut off', `${address.host}:${address.port}`)
      )
      await forgetDuplicates(queueName)
      await cutOff.send(Ping({ value: 'lost' }))
      while (!received.length) {
        await sleep(10)
      }
      const handled = once(events, 'handled')
      buses = [cutOff, await start(create('other', NATS_URL))]
      await handled
      proxy.mode = 'up'
      while (cutOff.health().transport.status !== 'up') {
        await sleep(20)
      }
      // Longer than a request waits for its answer, after which it's tried again
      await sleep(7_000)
      left = 0
      for await (const { state } of server.jsm.streams.list(
        `${prefix}.queue.${queueName}`
      )) {
        left += state.messages
      }
    })

    afterAll(async () => {
      await Promise.all(buses.map(async bus => bus.dispose()))
      await proxy.close()
    })

    it('should not put it back once another instance has handled it', () => {
      expect(received).toEqual(['cut off', 'other'])
      expect(left).toEqual(0)
    })
  })

  describe('when buses are stopped while messages keep arriving', () => {
    // Longer than everything below takes, so that whatever arrives after it has waited for the end of a lease. How often NATS
    // says it delivered a message doesn't tell: newer servers count a delivery to a request that had ended, which they
    // repeat at once.
    const LEASE_MS = 30_000
    const RESTARTS = 40
    const handled = new Set<string>()
    const late: string[] = []
    let sent = 0

    beforeAll(async () => {
      const create = () =>
        configure('restarts', { ackWaitMs: LEASE_MS })
          .withConcurrency(10)
          .withHandler(
            handlerFor(Ping, ({ value }) => {
              handled.add(value)
              if (performance.now() - startedAt >= LEASE_MS) {
                late.push(value)
              }
            })
          )
      const sender = await start(create())
      const startedAt = performance.now()
      let isSending = true
      const sending = (async () => {
        while (isSending) {
          await Promise.all(
            Array.from({ length: 5 }, async () =>
              sender.send(Ping({ value: String(sent++) }))
            )
          )
          await sleep(1)
        }
      })()
      await sender.stop()
      for (let i = 0; i < RESTARTS; i++) {
        const bus = await start(create())
        await sleep(50)
        await bus.dispose()
      }
      isSending = false
      await sending
      await sender.start()
      while (handled.size < sent) {
        await sleep(20)
      }
      await sender.dispose()
    })

    it('should handle them all', () => {
      expect(handled.size).toEqual(sent)
    })

    it('should leave none to wait for the end of its lease', () => {
      // In a cluster, another server can still deliver a few before it hears that nothing receives them
      if (!server.nc.info?.cluster) {
        expect(late).toEqual([])
      }
    })
  })

  describe('when the message stream is missing, and something else listens on its subjects', () => {
    let error: unknown

    beforeAll(async () => {
      const otherPrefix = `${prefix}-no-stream`
      const bus = configure('no-stream', { prefix: otherPrefix })
        .asSendOnly()
        .build()
      await bus.provision()
      await bus.initialize()
      server.nc.subscribe(`${otherPrefix}.message.>`, {
        callback: () => undefined
      })
      await server.nc.flush()
      await server.jsm.streams.delete(`${otherPrefix}-messages`)
      error = await bus.send(Ping({ value: 'lost' })).catch(reason => reason)
      await bus.dispose()
    })

    it('should reject the send, and name the stream', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as Error).message).toContain('-no-stream-messages')
    })
  })

  describe('when a request has a return address without a queue, and something else listens on it', () => {
    let bus: BusInstance
    let deadLetters: unknown[]
    const handled: string[] = []

    beforeAll(async () => {
      server.nc.subscribe(`${prefix}.queue.no-such-queue`, {
        callback: () => undefined
      })
      await server.nc.flush()
      const events = new EventEmitter()
      bus = await start(
        configure('listened-to')
          .withConcurrency(1)
          .withSentMessages(Pong)
          .withRecoverability(() => deadLetter())
          .withHandler(
            handlerFor(Ping, async ({ value }, _attributes, ctx) => {
              if (value === 'request') {
                await ctx.reply(Pong({}))
              }
              handled.push(value)
              events.emit(value)
            })
          )
      )
      const next = once(events, 'next')
      await bus.send(Ping({ value: 'request' }), { replyTo: 'no-such-queue' })
      await bus.send(Ping({ value: 'next' }))
      await next
      deadLetters = await server.takeDeadLetters('listened-to')
    })

    afterAll(async () => bus.dispose())

    it('should fail it, and go on to the next message', () => {
      expect(handled).toContain('next')
      expect(deadLetters).toMatchObject([
        {
          message: { value: 'request' },
          failure: { error: { name: 'EndpointNotFound' } }
        }
      ])
    })
  })

  describe('when messages of other systems cannot be read', () => {
    const LEASE_MS = 20_000
    const VALUES = Array.from({ length: 30 }, (_, i) => String(i))
    const HEADERS = [
      'My Header: x',
      'Über: x',
      'bus-attributes: {"messageId":"unread"}\r\nMy Header: x'
    ]
    const BODIES = ['', 'null', '7', '[]', '"text"', '{}', '{', '\u0000']
    const handled = new Set<string>()
    const abandoned: unknown[] = []
    let handledAfterMs: number
    let deadLetters: number
    let listed: number
    let bus: BusInstance

    beforeAll(async () => {
      const queueName = 'unreadable'
      const transport: Transport = new NatsTransport({
        queueName,
        prefix,
        connection: { servers: NATS_URL },
        ackWaitMs: LEASE_MS
      })
      bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withConcurrency(10)
        .withRecoverability(() => deadLetter())
        .withMiddleware({
          incoming: async ({ transportMessage }, next) => {
            if (transportMessage.abandonedDeliveries) {
              abandoned.push(transportMessage.id)
            }
            await next()
          }
        })
        .withHandler(
          handlerFor(Ping, ({ value }) => {
            handled.add(value)
          })
        )
        .build()
      await bus.provision()
      await bus.initialize()
      const subject = `${prefix}.message.${Ping.NAME}`
      const readable = JSON.stringify(Ping({ value: 'unreadable headers' }))
      for (const lines of HEADERS) {
        await server.publishRaw(
          subject,
          `NATS/1.0\r\n${lines}\r\n\r\n`,
          readable
        )
      }
      for (const body of BODIES) {
        await server.publishRaw(subject, 'NATS/1.0\r\n\r\n', body)
      }
      for (const value of VALUES) {
        await bus.send(Ping({ value }))
      }
      const startedAt = performance.now()
      await bus.start()
      while (handled.size < VALUES.length) {
        await sleep(10)
      }
      handledAfterMs = performance.now() - startedAt
      const stream = `${prefix}-dead-letters`
      const unreadable = HEADERS.length + BODIES.length
      deadLetters = 0
      while (
        deadLetters < unreadable &&
        performance.now() - startedAt < 8_000
      ) {
        deadLetters = await server.count(
          stream,
          `${prefix}.dead-letter.${queueName}`
        )
        await sleep(50)
      }
      // One that another system put there itself, with the same headers
      await server.publishRaw(
        `${prefix}.dead-letter.${queueName}`,
        `NATS/1.0\r\n${HEADERS[0]}\r\n\r\n`,
        readable
      )
      const { deadLetters: own, others } = await bus.listDeadLetters({
        limit: 100
      })
      listed =
        own.length + others.reduce((total, { count }) => total + count, 0)
    })

    afterAll(async () => bus.dispose())

    it('should handle the others without waiting for a lease', () => {
      expect([...handled].sort()).toEqual([...VALUES].sort())
      expect(handledAfterMs).toBeLessThan(5_000)
      expect(abandoned).toEqual([])
    })

    it('should dead-letter each of them', () => {
      expect(deadLetters).toEqual(HEADERS.length + BODIES.length)
    })

    it('should still list the dead letters', () => {
      expect(listed).toBeGreaterThanOrEqual(HEADERS.length + BODIES.length)
    })
  })
})
