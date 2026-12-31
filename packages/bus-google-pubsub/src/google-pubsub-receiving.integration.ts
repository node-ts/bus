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

const BusyCommand = createCommand('busy-command')
const QuietCommand = createCommand('quiet-command')

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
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
