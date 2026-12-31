import {
  BusInstance,
  defaultRecoverability,
  handlerFor,
  Logger
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { EventEmitter, once } from 'node:events'
import { inspect } from 'node:util'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll,
  takeAll
} from './test'

jest.setTimeout(60_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

/**
 * Keeps the warnings and errors that are logged
 */
const createLogger = (logs: string[]): Logger => {
  const ignore = () => undefined
  const keep = (message: string, meta?: object) => {
    logs.push(`${message} ${inspect(meta, { depth: null })}`)
  }
  return {
    debug: ignore,
    trace: ignore,
    info: ignore,
    warn: keep,
    error: keep,
    fatal: keep
  }
}

const FailingCommand = defineCommand(
  '@node-ts/bus-google-pubsub/failing-command'
)<{ value: string }>()

describe('GooglePubSubTransport', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe.each([
    // Without a retry before it, nothing has looked at the subscription lately
    ['the queue', 'queue', 3, false],
    ['the queue, just after a retry', 'queue', 3, true],
    ['the dead letter queue', 'dlq', 1, false],
    ['the dead letter queue, just after a dead letter', 'dlq', 1, true]
  ] as const)(
    'when the subscription of %s is deleted while a message fails',
    (_, suffix, maxAttempts, isUsedBefore) => {
      const queueName = `missing-${suffix}-${isUsedBefore ? 'used' : 'unused'}`
      const subscription = `${queueName}.${suffix}`
      const events = new EventEmitter()
      const logs: string[] = []
      let bus: BusInstance
      let health: ReturnType<BusInstance['health']>
      let healthAfter: ReturnType<BusInstance['health']>
      let deadLettered: string[]

      beforeAll(async () => {
        bus = configureBus(
          new GooglePubSubTransport(
            {
              queueName,
              deadLetterQueueName: queueName,
              projectId,
              ackDeadlineSeconds: 1
            },
            pubsub
          ),
          createLogger(logs)
        )
          .withHandler(
            handlerFor(FailingCommand, ({ value }) => {
              events.emit(value)
              throw new Error('fails')
            })
          )
          .withRecoverability(defaultRecoverability({ maxAttempts, delay: 0 }))
          .withAutoProvision()
          .build()
        await bus.initialize()
        await bus.start()
        const deadLetterQueue = `projects/${projectId}/subscriptions/${queueName}.dlq`
        if (isUsedBefore) {
          await bus.send(FailingCommand({ value: 'before' }))
          await takeAll(pubsub, deadLetterQueue)
          // Until its original is gone too
          await new Promise(resolve => setTimeout(resolve, 1_000))
        }
        await pubsub.subscription(subscription).delete()
        const failed = once(events, 'lost?')
        await bus.send(FailingCommand({ value: 'lost?' }))
        await failed
        // It's delivered again after its lease, rather than replaced by a copy that nobody keeps
        await once(events, 'lost?')
        // An outage only counts after 5 seconds, since one failure isn't one
        await new Promise(resolve => setTimeout(resolve, 5_500))
        health = bus.health()
        await bus.provision()
        deadLettered = (await takeAll(pubsub, deadLetterQueue)).map(
          ({ data }) => (JSON.parse(data.toString()) as { value: string }).value
        )
        await new Promise(resolve => setTimeout(resolve, 1_500))
        healthAfter = bus.health()
      })

      afterAll(async () => {
        await bus.dispose()
      })

      it('should not lose the message', () => {
        expect(deadLettered).toEqual(['lost?'])
      })

      it('should log an error that names the subscription and how to create it', () => {
        const errors = logs.join('\n')
        expect(errors).toContain(
          `projects/${projectId}/subscriptions/${subscription}`
        )
        expect(errors).toContain('bus provision')
      })

      it('should say what is missing in its health, until it is there again', () => {
        expect(health.transport).toMatchObject({
          status: 'down',
          code: 'NOT_FOUND',
          reason: expect.stringMatching(
            suffix === 'dlq'
              ? /dead letter queue.*bus provision/
              : /queue.*bus provision/
          )
        })
        expect(healthAfter.transport?.status).toEqual('up')
      })
    }
  )
})
