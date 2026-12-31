import { BusInstance, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll
} from './test'

jest.setTimeout(120_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const createCommand = (name: string) =>
  defineCommand(`@node-ts/bus-google-pubsub/${name}`)<{ value: string }>()

const DelayedCommand = createCommand('delayed-command')
const BusyCommand = createCommand('busy-command')
const QuietCommand = createCommand('quiet-command')

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe('when a message is delayed for longer than Pub/Sub can hold it', () => {
    const DELAY_MS = 5_000
    const createTransport = () =>
      new GooglePubSubTransport(
        { queueName: 'delays', projectId, ackDeadlineSeconds: 2 },
        pubsub,
        { maxHoldMs: 1_000 }
      )
    const createBus = (transport: GooglePubSubTransport) =>
      configureBus(transport)
        .withHandler(handlerFor(DelayedCommand, () => undefined))
        .withAutoProvision()
        .build()

    /**
     * Reads as the bus does, so that the counts of a delivery can be seen
     */
    const readNext = async (transport: GooglePubSubTransport) => {
      while (true) {
        const message = await transport.readNextMessage()
        if (message) {
          return message
        }
      }
    }

    describe.each([
      ['and the service keeps running', false],
      ['and the service is replaced meanwhile', true]
    ])('%s', (_, isReplaced) => {
      let transport: GooglePubSubTransport
      let bus: BusInstance
      let waitedMs: number
      let counts: [number, number | undefined]

      beforeAll(async () => {
        transport = createTransport()
        bus = createBus(transport)
        await bus.initialize()
        await transport.start()
        await bus.send(DelayedCommand({ value: 'delayed' }))
        const startedAt = Date.now()
        await transport.returnMessage(await readNext(transport), DELAY_MS)
        // Reading once is enough to have it hide the copy
        const reading = transport.readNextMessage()
        if (isReplaced) {
          // Once it has hidden the copy. It then ends without another word, as when the process is killed.
          await new Promise(resolve => setTimeout(resolve, 1_000))
          await transport.dispose({ signal: AbortSignal.abort() })
          transport = createTransport()
          bus = createBus(transport)
          await bus.initialize()
          await transport.start()
        }
        const message = (await reading) ?? (await readNext(transport))
        waitedMs = Date.now() - startedAt
        counts = [message.failedAttempts, message.abandonedDeliveries]
        await transport.deleteMessage(message)
        await transport.stop()
      })

      afterAll(async () => {
        await bus.dispose()
      })

      it('should deliver it once it is due', () => {
        expect(waitedMs).toBeGreaterThanOrEqual(DELAY_MS)
        expect(waitedMs).toBeLessThan(DELAY_MS + 4_000)
      })

      it('should not count the wait as a failure or an abandoned delivery', () => {
        expect(counts).toEqual([1, 0])
      })
    })
  })

  describe('when one message has a backlog', () => {
    let bus: BusInstance
    let handledBefore: number
    const BACKLOG = 200

    beforeAll(async () => {
      const handled = new EventEmitter()
      let busyCount = 0
      bus = configureBus(
        new GooglePubSubTransport({ queueName: 'fairness', projectId }, pubsub)
      )
        .withHandler(
          handlerFor(BusyCommand, async () => {
            busyCount++
            await new Promise(resolve => setTimeout(resolve, 10))
          })
        )
        .withHandler(
          handlerFor(QuietCommand, () => {
            handled.emit('quiet')
          })
        )
        .withConcurrency(1)
        .withAutoProvision()
        .build()
      await bus.initialize()
      await Promise.all(
        Array.from({ length: BACKLOG }, async (_, index) =>
          bus.send(BusyCommand({ value: String(index) }))
        )
      )
      await bus.send(QuietCommand({ value: 'quiet' }))
      const quiet = once(handled, 'quiet')
      await bus.start()
      await quiet
      handledBefore = busyCount
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should not keep another message waiting for it', () => {
      expect(handledBefore).toBeLessThan(BACKLOG / 4)
    })
  })

  describe('when a service handles 120 messages', () => {
    const commands = Array.from({ length: 120 }, (_, index) =>
      createCommand(`many-${index}`)
    )
    let bus: BusInstance
    let slowestMs: number
    const handled = new EventEmitter()

    beforeAll(async () => {
      const configuration = configureBus(
        new GooglePubSubTransport({ queueName: 'many', projectId }, pubsub)
      ).withAutoProvision()
      commands.forEach(command =>
        configuration.withHandler(
          handlerFor(command, ({ value }) => {
            handled.emit(value)
          })
        )
      )
      bus = configuration.build()
      await bus.initialize()
      await bus.start()
      // Until every subscription is polled
      await new Promise(resolve => setTimeout(resolve, 1_000))
      slowestMs = 0
      for (const index of [0, 60, 119]) {
        const value = randomUUID()
        const received = once(handled, value)
        const startedAt = Date.now()
        await bus.send(commands[index]({ value }))
        await received
        slowestMs = Math.max(slowestMs, Date.now() - startedAt)
      }
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should send and receive without waiting for the polls', () => {
      expect(slowestMs).toBeLessThan(1_000)
    })
  })
})
