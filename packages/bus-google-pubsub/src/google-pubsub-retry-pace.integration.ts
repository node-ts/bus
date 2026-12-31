import {
  BusInstance,
  defaultRecoverability,
  handlerFor
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { ABANDONED_DELIVERIES_ATTRIBUTE } from './message-attributes'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll
} from './test'

jest.setTimeout(60_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const FailOnceCommand = defineCommand(
  '@node-ts/bus-google-pubsub/fail-once-command'
)<{ value: string }>()

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe('when many messages failed just after one that was abandoned', () => {
    const queueName = 'retry-pace'
    // How long nothing is read ahead for once it arrived, and every retry is waited for
    const CAREFUL_MS = 10_000
    let bus: BusInstance
    const failed = new Set<string>()
    let retriedAfterMs: number

    beforeAll(async () => {
      const retried = new EventEmitter()
      bus = configureBus(
        new GooglePubSubTransport({ queueName, projectId }, pubsub)
      )
        .withHandler(
          handlerFor(FailOnceCommand, ({ value }) => {
            if (!failed.has(value)) {
              failed.add(value)
              throw new Error('fails')
            }
            retried.emit(value)
          })
        )
        .withConcurrency(1)
        .withRecoverability(defaultRecoverability({ delay: 0 }))
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.start()
      const startedAt = Date.now()
      await pubsub.topic(`${queueName}.queue`).publishMessage({
        json: FailOnceCommand({ value: 'abandoned' }),
        attributes: { [ABANDONED_DELIVERIES_ATTRIBUTE]: '1' }
      })
      while (Date.now() - startedAt < CAREFUL_MS - 1_000) {
        const value = `early-${failed.size}`
        const handled = once(retried, value)
        await bus.send(FailOnceCommand({ value }))
        await handled
      }
      // It's no longer careful then, and hasn't looked at the queue for so long that it does before the next retry
      await new Promise(resolve => setTimeout(resolve, 7_000))
      const handled = once(retried, 'late')
      const sentAt = Date.now()
      await bus.send(FailOnceCommand({ value: 'late' }))
      await handled
      retriedAfterMs = Date.now() - sentAt
    })

    afterAll(async () => {
      await bus.dispose()
    })

    it('should retry the next one without delay', () => {
      expect(failed.size).toBeGreaterThan(20)
      expect(retriedAfterMs).toBeLessThan(3_000)
    })
  })
})
