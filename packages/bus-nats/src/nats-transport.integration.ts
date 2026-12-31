import { ConsumerConfig } from '@nats-io/jetstream'
import { NodeConnectionOptions } from '@nats-io/transport-node'
import {
  Bus,
  BusConfiguration,
  BusHealth,
  BusInstance,
  deadLetter,
  EndpointNotFound,
  handlerFor,
  MessageNotSendable,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  retry,
  sleep,
  TransportMessage
} from '@node-ts/bus-core'
import { defineCommand, defineEvent, Message } from '@node-ts/bus-messages'
import {
  DeadLetteredMessage,
  silentLogger,
  TestSystemMessage,
  transportTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { AddressInfo, createServer } from 'node:net'
import {
  NatsConsumerNotUsable,
  NatsJetStreamNotAvailable,
  NatsServerTooOld,
  NatsStreamLimitsInactiveThreshold,
  NatsStreamNotUsable
} from './error'
import { covers } from './nats-names'
import { NatsTransport } from './nats-transport'
import { NatsTransportConfiguration } from './nats-transport-configuration'
import { NatsTransportMessage } from './nats-transport-message'
import { NATS_URL, RecordingProxy, TestServer } from './test'

jest.setTimeout(30_000)

const PING = '@node-ts/bus-nats/ping'
const PONG = '@node-ts/bus-nats/pong'
const Ping = defineCommand(PING)<{ value: string }>()
const Pong = defineEvent(PONG)<{ value: string }>()
const Unhandled = defineCommand('@node-ts/bus-nats/unhandled')<{
  value: string
}>()

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server
  const configuration: NatsTransportConfiguration = {
    queueName: 'bus-nats-test',
    prefix,
    connection: { servers: NATS_URL }
  }
  // A stream that others manage, which a custom handler receives from
  const externalSubject = `${prefix}-external.system-message`

  beforeAll(async () => {
    await server.connect()
    await server.jsm.streams.add({
      name: `${prefix}-external`,
      subjects: [`${prefix}-external.*`]
    })
  })
  afterAll(async () => server.close())

  transportTests(
    new NatsTransport(configuration),
    async systemMessage =>
      server.publish(externalSubject, JSON.stringify(new TestSystemMessage()), {
        messageId: randomUUID(),
        attributes: { systemMessage },
        stickyAttributes: {}
      }),
    externalSubject,
    async () => server.takeDeadLetters(configuration.queueName),
    undefined,
    { reportsUnreadableMessages: true }
  )

  const configure = (
    queueName: string,
    options: Partial<NatsTransportConfiguration> = {}
  ): BusConfiguration =>
    Bus.configure()
      .withLogger(() => silentLogger)
      .withTransport(
        new NatsTransport({ ...configuration, queueName, ...options })
      )

  const start = async (configured: BusConfiguration): Promise<BusInstance> => {
    const bus = configured.build()
    await bus.provision()
    await bus.initialize()
    await bus.start()
    return bus
  }

  const errorOf = async (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => undefined,
      error => error
    )

  describe('when a bus initializes before its resources are provisioned', () => {
    let error: unknown

    beforeAll(async () => {
      const bus = configure('unprovisioned', {
        prefix: `${prefix}-unprovisioned`
      })
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
      error = await errorOf(bus.initialize())
      await bus.dispose()
    })

    it('should name what is missing', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `NATS stream ${prefix}-unprovisioned-messages`,
        `NATS stream ${prefix}-unprovisioned-dead-letters`,
        `NATS consumer unprovisioned on stream ${prefix}-unprovisioned-queue~unprovisioned`,
        `NATS consumer unprovisioned on stream ${prefix}-unprovisioned-messages`
      ])
    })
  })

  describe('when a new handler has not been provisioned', () => {
    let error: unknown

    beforeAll(async () => {
      const old = configure('new-handler')
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
      await old.provision()
      await old.dispose()
      const bus = configure('new-handler')
        .withHandler(handlerFor(Ping, () => undefined))
        .withHandler(handlerFor(Pong, () => undefined))
        .build()
      error = await errorOf(bus.initialize())
      await bus.dispose()
    })

    it('should name its subscription', () => {
      expect((error as ResourcesNotProvisioned).missingResources).toEqual([
        `NATS subscription ${prefix}.message.${PONG} -> new-handler`
      ])
    })
  })

  describe('when provisioning as a dry run', () => {
    const dryPrefix = `${prefix}-dry`
    let plan: ProvisioningPlan
    let streams: string[]

    beforeAll(async () => {
      const bus = configure('dry/run', { prefix: dryPrefix })
        .withHandler(handlerFor(Ping, () => undefined))
        .withCustomHandler<Message>(async () => undefined, {
          resolveWith: () => false,
          topicIdentifier: 'uploads.created'
        })
        .withSentMessages(Pong)
        .build()
      const plans = await bus.provision({ dryRun: true })
      plan = plans[0]
      await bus.dispose()
      streams = await server.jsm.streams.names(`${dryPrefix}.>`).next()
    })

    it('should create nothing', () => {
      expect(streams).toEqual([])
    })

    it('should plan the streams and subscriptions', () => {
      expect(plan.resources.map(({ type, name }) => `${type} ${name}`)).toEqual(
        [
          `nats-stream ${dryPrefix}-messages`,
          `nats-stream ${dryPrefix}-queue~dry=2Frun`,
          `nats-stream ${dryPrefix}-dead-letters`,
          `nats-subscription ${dryPrefix}.queue.dry=2Frun -> dry=2Frun`,
          `nats-subscription ${dryPrefix}.message.${PING} -> dry=2Frun`,
          `nats-subscription uploads.created -> ${dryPrefix}~dry=2Frun`
        ]
      )
    })

    it('should list the permissions it needs at runtime, and no others', () => {
      const queue = `${dryPrefix}-queue~dry=2Frun.dry=2Frun`
      const messages = `${dryPrefix}-messages.dry=2Frun`
      const uploads = `*.${dryPrefix}~dry=2Frun`
      expect(plan.runtimePermissions).toEqual({
        format: 'nats-permissions',
        document: {
          publish: {
            allow: [
              `${dryPrefix}.message.${PING}`,
              `${dryPrefix}.message.${PONG}`,
              `${dryPrefix}.queue.*`,
              `${dryPrefix}.retry.dry=2Frun.*`,
              `${dryPrefix}.dead-letter.dry=2Frun`,
              '$JS.API.STREAM.NAMES',
              ...[queue, messages, uploads].flatMap(consumer => [
                `$JS.API.CONSUMER.INFO.${consumer}`,
                `$JS.API.CONSUMER.MSG.NEXT.${consumer}`,
                `$JS.ACK.${consumer}.>`,
                `$JS.ACK.*.*.${consumer}.>`
              ])
            ]
          },
          subscribe: { allow: [`_INBOX.${dryPrefix}.dry=2Frun.>`] }
        }
      })
    })
  })

  describe('when a bus sends, retries, replies and dead-letters', () => {
    const queueName = 'permissions'
    const { hostname, port } = new URL(NATS_URL)
    const proxy = new RecordingProxy({ host: hostname, port: Number(port) })
    const refused: string[] = []

    beforeAll(async () => {
      const events = new EventEmitter()
      const servers = await proxy.listen()
      const handled = (connection: NodeConnectionOptions) =>
        configure(queueName, { connection })
          .withSentMessages(Ping, Pong)
          .withRecoverability(({ failedAttempts }) =>
            failedAttempts < 3 ? retry(failedAttempts * 100) : deadLetter()
          )
          .withHandler(
            handlerFor(Ping, async ({ value }, _attributes, ctx) => {
              if (value === 'fails') {
                throw new Error('fails')
              }
              await ctx.reply(Pong({ value: 'reply' }))
            })
          )
          .withHandler(
            handlerFor(Pong, () => {
              events.emit('replied')
            })
          )
          .build()
      const deployer = handled({ servers: NATS_URL })
      const [plan] = await deployer.provision()
      await deployer.dispose()

      const bus = handled({ servers })
      await bus.initialize()
      await bus.start()
      const replied = once(events, 'replied')
      await bus.send(Ping({ value: 'replies' }))
      await bus.send(Ping({ value: 'fails' }))
      await replied
      await server.takeDeadLetters(queueName)
      await bus.dispose()

      const { publish, subscribe } = plan.runtimePermissions!
        .document as Record<string, { allow: string[] }>
      for (const [used, { allow }] of [
        [proxy.published, publish],
        [proxy.subscribed, subscribe]
      ] as const) {
        refused.push(
          ...[...used].filter(
            subject => !allow.some(allowed => covers(allowed, subject))
          )
        )
      }
    })

    afterAll(async () => proxy.close())

    it('should only use the subjects in its runtime permissions', () => {
      expect(proxy.published.size).toBeGreaterThan(5)
      expect(refused).toEqual([])
    })
  })

  describe('when provisioning a stream that exists with other settings', () => {
    const wrongPrefix = `${prefix}-wrong`
    let error: unknown

    beforeAll(async () => {
      await server.jsm.streams.add({
        name: `${wrongPrefix}-messages`,
        subjects: [`${wrongPrefix}.message.*`]
      })
      const bus = configure('wrong', { prefix: wrongPrefix })
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
      error = await errorOf(bus.provision())
      await bus.dispose()
    })

    it('should name the stream and the setting', () => {
      expect(error).toBeInstanceOf(NatsStreamNotUsable)
      expect(error).toMatchObject({
        message: expect.stringMatching(
          /-wrong-messages.*retention is limits.*interest/
        )
      })
    })
  })

  describe('when two environments receive from a stream of others, and their names join to the same', () => {
    const received: Record<string, number> = {}
    const EVENTS = 10
    let buses: BusInstance[]

    beforeAll(async () => {
      const subject = `${prefix}-external.joined`
      const events = new EventEmitter()
      const receive = async (environment: string, queueName: string) => {
        received[environment] = 0
        return start(
          configure(queueName, { prefix: environment }).withCustomHandler(
            async () => {
              received[environment]++
              events.emit('received')
            },
            { resolveWith: () => true, topicIdentifier: subject }
          )
        )
      }
      buses = [
        await receive(`${prefix}-staging`, 'eu-orders'),
        await receive(`${prefix}-staging-eu`, 'orders')
      ]
      for (let i = 0; i < EVENTS; i++) {
        await server.publish(subject, JSON.stringify({ $name: 'joined' }))
      }
      const countAll = () =>
        Object.values(received).reduce((total, count) => total + count, 0)
      const deadline = performance.now() + 5_000
      while (countAll() < 2 * EVENTS && performance.now() < deadline) {
        await sleep(20)
      }
    })

    afterAll(async () => Promise.all(buses.map(async bus => bus.dispose())))

    it('should deliver every event to both', () => {
      expect(Object.values(received)).toEqual([EVENTS, EVENTS])
    })
  })

  describe('when a consumer was made by hand with settings that lose messages', () => {
    const stream = `${prefix}-messages`
    const byHand = () =>
      configure('by-hand')
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
    let refused: unknown
    let config: Partial<ConsumerConfig>
    let notChangeable: unknown

    beforeAll(async () => {
      const add = async (settings: Partial<ConsumerConfig>) => {
        await server.jsm.consumers.delete(stream, 'by-hand')
        await server.jsm.consumers.add(stream, {
          durable_name: 'by-hand',
          filter_subject: `${prefix}.message.${PING}`,
          ...settings
        })
      }
      const run = async (step: (bus: BusInstance) => Promise<unknown>) => {
        const bus = byHand()
        const error = await errorOf(step(bus))
        await bus.dispose()
        return error
      }
      await run(async bus => bus.provision())
      await add({ ack_policy: 'explicit', max_deliver: 1, max_ack_pending: 1 })
      refused = await run(async bus => bus.initialize())
      await run(async bus => bus.provision())
      ;({ config } = await server.jsm.consumers.info(stream, 'by-hand'))
      await add({ ack_policy: 'none' })
      notChangeable = await run(async bus => bus.provision())
    })

    it('should name the setting when the bus starts', () => {
      expect(refused).toBeInstanceOf(ResourcesNotProvisioned)
      expect((refused as ResourcesNotProvisioned).missingResources).toEqual([
        `NATS consumer by-hand on stream ${stream} with max_deliver -1, which is 1`
      ])
    })

    it('should change them when it is provisioned', () => {
      expect(config).toMatchObject({ max_deliver: -1, max_ack_pending: -1 })
    })

    it('should name one that cannot be changed', () => {
      expect(notChangeable).toBeInstanceOf(NatsConsumerNotUsable)
      expect(notChangeable).toMatchObject({
        message: expect.stringMatching(/by-hand.*ack_policy explicit/)
      })
    })
  })

  describe('when a stream of others limits the inactive_threshold of its consumers', () => {
    const stream = `${prefix}-limited`
    const subject = `${prefix}-limited.created`
    let provisionError: unknown
    let initializeError: unknown
    let consumers: string[]

    beforeAll(async () => {
      await server.jsm.streams.add({
        name: stream,
        subjects: [subject],
        consumer_limits: { inactive_threshold: 3_600_000_000_000 }
      })
      const bus = configure('limited')
        .withCustomHandler(async () => undefined, {
          resolveWith: () => true,
          topicIdentifier: subject
        })
        .build()
      provisionError = await errorOf(bus.provision())
      initializeError = await errorOf(bus.initialize())
      await bus.dispose()
      consumers = []
      for await (const { name } of server.jsm.consumers.list(stream)) {
        consumers.push(name)
      }
    })

    it.each([
      ['provision', () => provisionError],
      ['initialize', () => initializeError]
    ])('should name the stream, the limit and the fix at %s', (_, error) => {
      expect(error()).toBeInstanceOf(NatsStreamLimitsInactiveThreshold)
      expect(error()).toMatchObject({
        message: expect.stringMatching(
          /-limited.*consumer_limits\.inactive_threshold of 3600000 ms/
        ),
        help: expect.stringContaining('Remove the limit')
      })
    })

    it('should leave no consumer in it', () => {
      expect(consumers).toEqual([])
    })
  })

  describe('when a consumer is paused', () => {
    const queueName = 'paused'
    let paused: BusHealth
    let resumed: BusHealth
    let bus: BusInstance

    beforeAll(async () => {
      bus = configure(queueName)
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
      await bus.provision()
      const { consumers } = server.jsm
      await consumers.pause(
        `${prefix}-messages`,
        queueName,
        new Date(Date.now() + 3_600_000)
      )
      await bus.initialize()
      await bus.start()
      while (bus.health().status === 'healthy' || !bus.health().ready) {
        await sleep(20)
      }
      paused = bus.health()
      await consumers.resume(`${prefix}-messages`, queueName)
      while (bus.health().transport.status !== 'up') {
        await sleep(50)
      }
      resumed = bus.health()
    })

    afterAll(async () => bus.dispose())

    it('should say so in its health, and stay live', () => {
      expect(paused).toMatchObject({
        live: true,
        status: 'unhealthy',
        transport: {
          status: 'down',
          reason: 'A NATS consumer that the bus receives through is paused'
        }
      })
    })

    it('should be healthy once it is resumed', () => {
      expect(resumed.status).toEqual('healthy')
    })
  })

  describe('when provisioning again with another ackWaitMs', () => {
    let leaseMs: number

    beforeAll(async () => {
      const provision = async (ackWaitMs: number) => {
        const bus = configure('lease', { ackWaitMs })
          .withHandler(handlerFor(Ping, () => undefined))
          .build()
        await bus.provision()
        await bus.dispose()
      }
      await provision(10_000)
      await provision(20_000)
      // One that's configured otherwise still has the lease that NATS gives it
      const transport = new NatsTransport({
        ...configuration,
        queueName: 'lease'
      })
      const bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .withHandler(handlerFor(Ping, () => undefined))
        .build()
      await bus.initialize()
      leaseMs = transport.leaseMs
      await bus.dispose()
    })

    it('should change the consumers, whose lease the bus then keeps to', () => {
      expect(leaseMs).toEqual(20_000)
    })
  })

  describe('when a new version is provisioned while the old one receives', () => {
    const queueName = 'rolling'
    const events = new EventEmitter()
    const received: string[] = []
    let old: BusInstance
    let current: BusInstance

    beforeAll(async () => {
      const receive = (version: string) => (message: { value: string }) => {
        received.push(`${version} ${message.value}`)
        events.emit('received')
      }
      const until = async (count: number) => {
        while (received.length < count) {
          await once(events, 'received')
        }
      }
      old = await start(
        configure(queueName).withHandler(handlerFor(Ping, receive('old')))
      )
      const configured = configure(queueName).withHandler(
        handlerFor(Pong, receive('new'))
      )
      const deployer = configured.build()
      await deployer.provision()
      await deployer.dispose()
      const first = until(1)
      await old.send(Ping({ value: 'ping' }))
      await first
      await old.dispose()
      current = await start(
        configure(queueName).withHandler(handlerFor(Pong, receive('new')))
      )
      const second = until(2)
      await current.publish(Pong({ value: 'pong' }))
      await second
    })

    afterAll(async () => current.dispose())

    it('should keep delivering to the old version, and deliver to the new one', () => {
      expect(received).toEqual(['old ping', 'new pong'])
    })
  })

  describe('when two services handle an event, and one of them fails', () => {
    const events = new EventEmitter()
    const received: Record<string, number[]> = { failing: [], other: [] }
    const headers: string[][] = []
    let buses: BusInstance[]

    beforeAll(async () => {
      buses = await Promise.all([
        start(
          configure('failing')
            .withRecoverability(() => retry(200))
            .withMiddleware({
              incoming: async ({ transportMessage }, next) => {
                const { raw, failedAttempts } =
                  transportMessage as TransportMessage<NatsTransportMessage>
                received.failing.push(failedAttempts)
                headers.push([...raw.headers.keys()])
                await next()
              }
            })
            .withHandler(
              handlerFor(Pong, () => {
                if (received.failing.length < 3) {
                  throw new Error('fails')
                }
                events.emit('handled')
              })
            )
        ),
        start(
          configure('other')
            .withMiddleware({
              incoming: async ({ transportMessage }, next) => {
                received.other.push(transportMessage.failedAttempts)
                await next()
              }
            })
            .withHandler(handlerFor(Pong, () => undefined))
        )
      ])
      const handled = once(events, 'handled')
      await buses[0].publish(Pong({ value: 'event' }))
      await handled
    })

    afterAll(async () => Promise.all(buses.map(async bus => bus.dispose())))

    it('should retry it for that one alone', () => {
      expect(received).toEqual({ failing: [0, 1, 2], other: [0] })
    })

    it('should not keep the headers that NATS acts on in the copies', () => {
      // The first is as the bus sent it, with the id that NATS finds duplicates by
      const [, ...copies] = headers
      const own = copies.map(names =>
        names.filter(name => !/^Nats-(Msg-Id|Schedule.*)$/.test(name))
      )
      expect(own).toHaveLength(2)
      expect(own.flat().filter(name => /^nats-/i.test(name))).toEqual([])
    })
  })

  describe('when a message is sent twice with the same messageId', () => {
    const received: (string | undefined)[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const events = new EventEmitter()
      bus = await start(
        configure('same-id').withHandler(
          handlerFor(Ping, (_, { messageId }) => {
            received.push(messageId)
            if (received.length === 2) {
              events.emit('both')
            }
          })
        )
      )
      const both = once(events, 'both')
      await bus.send(Ping({ value: 'first' }), { messageId: 'same' })
      await bus.send(Ping({ value: 'second' }), { messageId: 'same' })
      await both
    })

    afterAll(async () => bus.dispose())

    it('should deliver both', () => {
      expect(received).toEqual(['same', 'same'])
    })
  })

  describe('when more messages arrive than are being read', () => {
    const LEASE_MS = 2_000

    /**
     * Sends a message through each of two streams to an instance that handles one at a time, so it holds the other. Then
     * starts a second instance, which has nothing to do.
     * @returns which instance handled each, and with which counts, in order
     */
    const receiveBoth = async (queueName: string, handlingMs: number) => {
      const events = new EventEmitter()
      const deliveries: { instance: string; counts: unknown[] }[] = []
      const startInstance = async (instance: string) =>
        start(
          configure(queueName, { ackWaitMs: LEASE_MS })
            .withConcurrency(1)
            .withMiddleware({
              incoming: async ({ transportMessage }, next) => {
                const { failedAttempts, abandonedDeliveries } = transportMessage
                deliveries.push({
                  instance,
                  counts: [failedAttempts, abandonedDeliveries]
                })
                await next()
                events.emit('handled')
              }
            })
            .withHandler(handlerFor(Ping, async () => sleep(handlingMs)))
        )
      const pendingOf = async (stream: string) =>
        (await server.jsm.consumers.info(stream, queueName)).num_ack_pending

      const first = await startInstance('first')
      await Promise.all([
        first.send(Ping({ value: 'through messages' })),
        server.publish(
          `${prefix}.queue.${queueName}`,
          JSON.stringify(Ping({ value: 'through the queue' }))
        )
      ])
      while (
        !(await pendingOf(`${prefix}-messages`)) ||
        !(await pendingOf(`${prefix}-queue~${queueName}`))
      ) {
        await sleep(10)
      }
      const second = await startInstance('second')
      let handled = 0
      while (handled < 2) {
        await once(events, 'handled')
        handled++
      }
      await Promise.all([first.dispose(), second.dispose()])
      return deliveries
    }

    it('should renew one that is held, so that no other instance gets it', async () => {
      expect(await receiveBoth('held', 0.8 * LEASE_MS)).toEqual([
        { instance: 'first', counts: [0, 0] },
        { instance: 'first', counts: [0, 0] }
      ])
    })

    it('should put one back that is not read for a whole lease, without counting that', async () => {
      expect(await receiveBoth('put-back', 2 * LEASE_MS)).toEqual([
        { instance: 'first', counts: [0, 0] },
        { instance: 'second', counts: [0, 0] }
      ])
    })
  })

  describe('when a consumer is deleted while a bus receives', () => {
    const queueName = 'deleted'
    const events = new EventEmitter()
    let bus: BusInstance
    let health: BusHealth
    let isHealthyAgain = false
    let received: unknown[]

    beforeAll(async () => {
      bus = await start(
        configure(queueName).withHandler(
          handlerFor(Ping, ({ value }) => {
            events.emit('received', value)
          })
        )
      )
      while (!bus.health().ready) {
        await sleep(20)
      }
      await server.jsm.consumers.delete(`${prefix}-messages`, queueName)
      while (bus.health().status === 'healthy') {
        await sleep(20)
      }
      health = bus.health()
      await bus.provision()
      while (bus.health().status !== 'healthy') {
        await sleep(20)
      }
      isHealthyAgain = true
      const receiving = once(events, 'received')
      await bus.send(Ping({ value: 'after' }))
      received = await receiving
    })

    afterAll(async () => bus.dispose())

    it('should say so in its health, and stay live', () => {
      expect(health).toMatchObject({
        live: true,
        status: 'unhealthy',
        transport: {
          status: 'down',
          reason: 'A NATS consumer that the bus receives through does not exist'
        }
      })
      expect(JSON.stringify(health)).not.toContain(queueName)
    })

    it('should receive again once it is provisioned, without a restart', () => {
      expect(isHealthyAgain).toEqual(true)
      expect(received).toEqual(['after'])
    })
  })

  describe('when the queue is deleted, and a message has to be retried', () => {
    const queueName = 'no-queue'
    let bus: BusInstance
    let deadLetters: DeadLetteredMessage[]

    beforeAll(async () => {
      bus = await start(
        configure(queueName)
          .withRecoverability(() => retry(1_000))
          .withHandler(
            handlerFor(Ping, async () => {
              await server.jsm.streams.delete(`${prefix}-queue~${queueName}`)
              throw new Error('fails')
            })
          )
      )
      await bus.send(Ping({ value: 'to dead-letter' }))
      deadLetters = await server.takeDeadLetters(queueName)
    })

    afterAll(async () => bus.dispose())

    it('should dead-letter it, since nothing would deliver it again', () => {
      expect(deadLetters.map(({ message }) => message)).toMatchObject([
        { value: 'to dead-letter' }
      ])
    })
  })

  describe('when sending', () => {
    let bus: BusInstance

    beforeAll(async () => {
      bus = configure('sender').asSendOnly().build()
      await bus.provision()
      await bus.initialize()
    })

    afterAll(async () => bus.dispose())

    it('should resolve for a command that nothing handles', async () => {
      await expect(
        bus.send(Unhandled({ value: 'dropped' }))
      ).resolves.toBeUndefined()
    })

    it('should reject for an address without a queue', async () => {
      const transport = new NatsTransport({
        ...configuration,
        queueName: 'to-address'
      })
      const other = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(transport)
        .asSendOnly()
        .build()
      await other.initialize()
      const send = async (address: string) =>
        transport.sendToAddress(address, Ping({ value: 'reply' }), {
          attributes: {},
          stickyAttributes: {}
        })
      await expect(send('no-such-queue')).rejects.toThrow(EndpointNotFound)
      await expect(send('')).rejects.toThrow(EndpointNotFound)
      await expect(send('x'.repeat(10_000))).rejects.toThrow(EndpointNotFound)
      await other.dispose()
    })

    it('should reject for a message that is too large', async () => {
      await expect(
        bus.send(Ping({ value: 'x'.repeat(1024 * 1024) }))
      ).rejects.toThrow(MessageNotSendable)
    })
  })

  /**
   * Initializes a bus on a server that accepts connections, and answers nothing else
   * @returns what it rejects with
   */
  const initializeOn = async (version: string): Promise<unknown> => {
    const fake = createServer(socket => {
      socket.on('error', () => undefined)
      socket.write(
        `INFO ${JSON.stringify({ version, max_payload: 1_048_576, headers: true, proto: 1 })}\r\n`
      )
      socket.on('data', data => {
        if (data.includes('PING')) {
          socket.write('PONG\r\n')
        }
      })
    })
    await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve))
    const { port } = fake.address() as AddressInfo
    const bus = configure('fake', {
      connection: { servers: `127.0.0.1:${port}` }
    })
      .withHandler(handlerFor(Ping, () => undefined))
      .build()
    const error = await errorOf(bus.initialize())
    await bus.dispose()
    await new Promise(resolve => fake.close(resolve))
    return error
  }

  describe('when JetStream does not answer', () => {
    let error: unknown

    beforeAll(async () => {
      error = await initializeOn('2.15.4')
    })

    it('should say so', () => {
      expect(error).toBeInstanceOf(NatsJetStreamNotAvailable)
    })
  })

  describe('when the server is too old', () => {
    let error: unknown

    beforeAll(async () => {
      error = await initializeOn('2.12.3')
    })

    it('should say which version it needs', () => {
      expect(error).toBeInstanceOf(NatsServerTooOld)
      expect(error).toMatchObject({
        message: expect.stringMatching(/2\.12\.4.*2\.12\.3/)
      })
    })
  })
})
