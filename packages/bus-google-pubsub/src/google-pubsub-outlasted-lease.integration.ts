import {
  BusInstance,
  defaultRecoverability,
  handlerFor
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll,
  takeAll
} from './test'

jest.setTimeout(120_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const ABANDONED_LIMIT = 4
const LEASE_SECONDS = 1

const SlowCommand = defineCommand('@node-ts/bus-google-pubsub/slow-command')<{
  value: string
}>()

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe.each([
    ['one instance', 1],
    ['three instances', 3]
  ])(
    'when a handler outlasts its lease and then fails, on %s',
    (_, instanceCount) => {
      const queueName = `outlasted-${instanceCount}`
      let buses: BusInstance[]
      let attempts = 0
      let attemptsAtEnd: number
      let deadLetterCount: number

      beforeAll(async () => {
        buses = Array.from({ length: instanceCount }, () =>
          configureBus(
            new GooglePubSubTransport(
              {
                queueName,
                deadLetterQueueName: queueName,
                projectId,
                ackDeadlineSeconds: LEASE_SECONDS
              },
              pubsub
            )
          )
            .withHandler(
              handlerFor(SlowCommand, async () => {
                attempts++
                await new Promise(resolve =>
                  setTimeout(resolve, 4 * LEASE_SECONDS * 1_000)
                )
                throw new Error('fails')
              })
            )
            .withConcurrency(20)
            .withMaxLeaseRenewal(LEASE_SECONDS * 1_000)
            .withAbandonedMessageLimit(ABANDONED_LIMIT)
            .withRecoverability(
              defaultRecoverability({ maxAttempts: 4, delay: 50 })
            )
            .withAutoProvision()
            .build()
        )
        for (const bus of buses) {
          await bus.initialize()
          await bus.start()
        }
        await buses[0].send(SlowCommand({ value: 'slow' }))
        const deadLetterQueue = `projects/${projectId}/subscriptions/${queueName}.dlq`
        deadLetterCount = (await takeAll(pubsub, deadLetterQueue)).length
        // Until the attempts that still run have failed too, and whatever they'd leave was delivered
        await new Promise(resolve => setTimeout(resolve, 8_000))
        attemptsAtEnd = attempts
        await new Promise(resolve => setTimeout(resolve, 4_000))
        const [more] = await pubsub.topic(`${queueName}.dlq`).getSubscriptions()
        expect(more).toHaveLength(1)
        await pubsub.topic(`${queueName}.dlq`).publishMessage({ json: {} })
        deadLetterCount += (await takeAll(pubsub, deadLetterQueue)).length - 1
      })

      afterAll(async () => {
        await Promise.all(buses.map(async bus => bus.dispose()))
      })

      it('should dead-letter it once', () => {
        expect(deadLetterCount).toEqual(1)
      })

      it('should end, after about as many attempts as deliveries may be abandoned', () => {
        expect(attempts).toEqual(attemptsAtEnd)
        // Pub/Sub's count can be off by one
        expect(attempts).toBeLessThanOrEqual(ABANDONED_LIMIT + 1)
      })
    }
  )
})
