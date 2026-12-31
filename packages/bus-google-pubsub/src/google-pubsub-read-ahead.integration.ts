import { BusInstance, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import {
  ABANDONED_MESSAGE_LIMIT,
  CRASHING_VALUE,
  CrashTestCommand,
  runUntilKilled
} from '@node-ts/bus-test'
import { join } from 'node:path'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { ABANDONED_DELIVERIES_ATTRIBUTE } from './message-attributes'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll,
  DistantServer,
  emulatorAddress,
  emulatorHost,
  takeAll
} from './test'

jest.setTimeout(180_000)

const LEASE_SECONDS = 2

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const createTransport = (queueName: string, client = pubsub) =>
  new GooglePubSubTransport(
    {
      queueName,
      deadLetterQueueName: queueName,
      projectId,
      ackDeadlineSeconds: LEASE_SECONDS
    },
    client
  )

const BacklogCommand = defineCommand(
  '@node-ts/bus-google-pubsub/backlog-command'
)<{ value: number }>()

const until = async (condition: () => boolean, timeoutMs = 60_000) => {
  const startedAt = Date.now()
  while (!condition() && Date.now() - startedAt < timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe('when a message kills its process while others are read ahead', () => {
    const MESSAGE_COUNT = 400
    const exits: unknown[] = []
    let bus: BusInstance
    let deadLettered: string[]

    beforeAll(async () => {
      const queueName = 'crashing-backlog'
      bus = configureBus(createTransport(queueName))
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .withAbandonedMessageLimit(ABANDONED_MESSAGE_LIMIT)
        .withAutoProvision()
        .build()
      await bus.initialize()
      for (let i = 0; i < MESSAGE_COUNT; i++) {
        await bus.send(
          CrashTestCommand({
            value: i === 20 ? CRASHING_VALUE : `innocent-${i}`
          })
        )
      }
      for (let i = 0; i < ABANDONED_MESSAGE_LIMIT; i++) {
        exits.push(
          await runUntilKilled(join(__dirname, 'test/crashing-backlog.mts'), {
            PUBSUB_EMULATOR_HOST: emulatorHost,
            PROJECT_ID: projectId,
            QUEUE_NAME: queueName,
            ACK_DEADLINE_SECONDS: String(LEASE_SECONDS)
          })
        )
      }
      await bus.start()
      // Everything else has been delivered again by then
      await new Promise(resolve => setTimeout(resolve, 10_000))
      deadLettered = (
        await takeAll(
          pubsub,
          `projects/${projectId}/subscriptions/${queueName}.dlq`
        )
      ).map(
        ({ data }) => (JSON.parse(data.toString()) as { value: string }).value
      )
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should only dead-letter the one that kills it', () => {
      expect(exits).toEqual(Array(ABANDONED_MESSAGE_LIMIT).fill('SIGKILL'))
      expect(deadLettered).toEqual([CRASHING_VALUE])
    })
  })

  describe('when an instance with a backlog has a handler that hangs', () => {
    const MESSAGE_COUNT = 1_500
    const handled = new Set<number>()
    let buses: BusInstance[]
    let isHanging = false
    let letGo: () => void

    beforeAll(async () => {
      const hanging = new Promise<void>(resolve => (letGo = resolve))
      const createBus = (handle: () => Promise<void> | void) =>
        configureBus(createTransport('hanging'))
          .withHandler(
            handlerFor(BacklogCommand, async ({ value }) => {
              await handle()
              handled.add(value)
            })
          )
          .withAutoProvision()
          .build()
      buses = [
        createBus(async () => {
          if (handled.size > 200) {
            isHanging = true
            await hanging
          }
          await new Promise(resolve => setTimeout(resolve, 1))
        }),
        createBus(() => undefined)
      ]
      for (const bus of buses) {
        await bus.initialize()
      }
      await Promise.all(
        Array.from({ length: MESSAGE_COUNT }, async (_, value) =>
          buses[0].send(BacklogCommand({ value }))
        )
      )
      await buses[0].start()
      await until(() => isHanging)
      await buses[1].start()
      await until(() => handled.size === MESSAGE_COUNT - 1, 20_000)
    })

    afterAll(async () => {
      letGo()
      await Promise.all(buses.map(async bus => bus.dispose()))
    })

    it('should let another instance handle what it had read ahead', () => {
      expect(handled.size).toEqual(MESSAGE_COUNT - 1)
    })
  })

  describe('when a bus stops and starts again and again with a backlog', () => {
    const MESSAGE_COUNT = 2_000
    const deliveries = new Map<number, number>()
    let abandonedCount = 0
    let bus: BusInstance

    beforeAll(async () => {
      bus = configureBus(createTransport('restarting'))
        .withMiddleware({
          incoming: async (ctx, next) => {
            abandonedCount += ctx.transportMessage.abandonedDeliveries ?? 0
            await next()
          }
        })
        .withHandler(
          handlerFor(BacklogCommand, async ({ value }) => {
            deliveries.set(value, (deliveries.get(value) ?? 0) + 1)
            await new Promise(resolve => setTimeout(resolve, 2))
          })
        )
        .withConcurrency(5)
        .withAutoProvision()
        .build()
      await bus.initialize()
      await Promise.all(
        Array.from({ length: MESSAGE_COUNT }, async (_, value) =>
          bus.send(BacklogCommand({ value }))
        )
      )
      for (let i = 0; i < 8; i++) {
        await bus.start()
        await new Promise(resolve => setTimeout(resolve, 100))
        await bus.stop()
      }
      await bus.start()
      await until(() => deliveries.size === MESSAGE_COUNT)
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should handle every message once', () => {
      expect(deliveries.size).toEqual(MESSAGE_COUNT)
      expect([...deliveries.values()].filter(count => count > 1)).toEqual([])
    })

    it('should not leave any for its lease to end', () => {
      expect(abandonedCount).toEqual(0)
    })
  })

  describe('when messages that were abandoned twice arrive during a backlog', () => {
    const MESSAGE_COUNT = 2_000
    const ABANDONED_COUNT = 3
    // Requests for more messages overlap, as they do on Google
    const server = new DistantServer(emulatorAddress(), 25)
    const order: number[] = []
    let bus: BusInstance

    beforeAll(async () => {
      const queueName = 'abandoned-backlog'
      bus = configureBus(
        createTransport(
          queueName,
          createEmulatorClient(projectId, await server.listen())
        )
      )
        .withHandler(
          handlerFor(BacklogCommand, async ({ value }) => {
            await new Promise(resolve => setTimeout(resolve, 20))
            order.push(value)
          })
        )
        .withConcurrency(10)
        .withAutoProvision()
        .build()
      await bus.initialize()
      await Promise.all(
        Array.from({ length: MESSAGE_COUNT }, async (_, value) =>
          bus.send(BacklogCommand({ value }))
        )
      )
      await Promise.all(
        Array.from({ length: ABANDONED_COUNT }, async (_, index) =>
          pubsub.topic(`${queueName}.queue`).publishMessage({
            json: BacklogCommand({ value: -1 - index }),
            attributes: { [ABANDONED_DELIVERIES_ATTRIBUTE]: '2' }
          })
        )
      )
      await bus.start()
      await until(() => order.length >= MESSAGE_COUNT + ABANDONED_COUNT)
    })

    afterAll(async () => {
      await bus.dispose()
      await server.close()
    })

    it('should handle them before the backlog is gone, so that they no longer slow it down', () => {
      expect(order).toHaveLength(MESSAGE_COUNT + ABANDONED_COUNT)
      const last = order.findLastIndex(value => value < 0)
      expect(last).toBeLessThan(MESSAGE_COUNT / 2)
    })
  })
})
