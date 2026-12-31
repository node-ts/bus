import { BusInstance, FAILURE_HEADER, handlerFor } from '@node-ts/bus-core'
import {
  DeadLetterTestEvent,
  deadLetterTests,
  runUntilKilled
} from '@node-ts/bus-test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GooglePubSubDeadLetterQueueUnsafe } from './error'
import { GooglePubSubMessage } from './google-pubsub-message'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorHost,
  takeAll
} from './test'

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

describe('GooglePubSubTransport dead letters', () => {
  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  deadLetterTests(
    queueName => new GooglePubSubTransport({ queueName, projectId }, pubsub),
    {
      isShared: true,
      isAlwaysIncomplete: true,
      deleteQueue: async queueName => {
        await pubsub.subscription(`${queueName}.queue`).delete()
      },
      readHeaders: ({ raw }) => (raw as GooglePubSubMessage).attributes
    }
  )

  const createBus = (queueName: string): BusInstance =>
    configureBus(
      new GooglePubSubTransport(
        { queueName, deadLetterQueueName: queueName, projectId },
        pubsub
      )
    )
      .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
      .build()

  /**
   * Puts a message straight in a dead letter queue
   */
  const deadLetter = async (
    queueName: string,
    messageId: string,
    attributes: Record<string, string>
  ) =>
    pubsub.topic(`${queueName}.dlq`).publishMessage({
      json: DeadLetterTestEvent({ value: messageId }),
      attributes: { messageId, ...attributes }
    })

  describe('when Pub/Sub moved a message there itself', () => {
    const queueName = 'moved-by-pubsub'
    let sut: BusInstance

    beforeAll(async () => {
      sut = createBus(queueName)
      await sut.provision()
      const sources = {
        own: [`${queueName}.from.an-event`, projectId],
        other: ['shipping.queue', projectId],
        elsewhere: ['shipping.queue', 'another-project']
      }
      for (const [id, [subscription, project]] of Object.entries(sources)) {
        await deadLetter(queueName, id, {
          CloudPubSubDeadLetterSourceDeliveryCount: '100',
          CloudPubSubDeadLetterSourceSubscription: subscription,
          CloudPubSubDeadLetterSourceSubscriptionProject: project
        })
      }
    })

    afterAll(async () => {
      await sut.dispose()
    })

    it('should list those of the service, and name the others', async () => {
      const { deadLetters, others } = await sut.listDeadLetters()
      expect(deadLetters.map(({ messageId }) => messageId)).toEqual(['own'])
      expect(others).toEqual(
        expect.arrayContaining([
          { endpoint: 'shipping', count: 1 },
          {
            endpoint: 'projects/another-project/subscriptions/shipping.queue',
            count: 1
          }
        ])
      )
    })

    it('should replay it without what Pub/Sub added', async () => {
      const { deadLetters } = await sut.listDeadLetters()
      const { changed } = await sut.replayDeadLetters({
        ids: deadLetters.map(({ id }) => id)
      })
      expect(changed).toHaveLength(1)
      const replayed = await takeAll(
        pubsub,
        `projects/${projectId}/subscriptions/${queueName}.queue`
      )
      expect(replayed.map(({ attributes }) => attributes)).toEqual([
        { messageId: 'own' }
      ])
    })
  })

  describe('when looking at a dead letter could move it', () => {
    it('should refuse to', async () => {
      const queueName = 'unsafe'
      const sut = createBus(queueName)
      await sut.provision()
      await pubsub.subscription(`${queueName}.dlq`).setMetadata({
        deadLetterPolicy: {
          deadLetterTopic: `projects/${projectId}/topics/${queueName}.queue`,
          maxDeliveryAttempts: 5
        }
      })
      await expect(sut.listDeadLetters()).rejects.toBeInstanceOf(
        GooglePubSubDeadLetterQueueUnsafe
      )
      await sut.dispose()
    })
  })

  // The shared suite waits for a read that's complete, which none of Pub/Sub's is
  describe('when the process is killed while it replays', () => {
    const MESSAGE_COUNT = 40

    it.each([0, 5, 30])(
      'should lose none and repeat at most the last (after %i ms)',
      async delay => {
        const queueName = `killed-${delay}`
        const sut = createBus(queueName)
        await sut.provision()
        await sut.dispose()
        const messageIds = Array.from(
          { length: MESSAGE_COUNT },
          (_, index) => `${queueName}-${index}`
        )
        const idOf = new Map<string, string>()
        for (const messageId of messageIds) {
          const id = await deadLetter(queueName, messageId, {
            [FAILURE_HEADER]: JSON.stringify({
              error: { name: 'Error', message: 'failed' },
              failedAttempts: 1,
              failedAt: new Date().toISOString(),
              endpoint: queueName,
              messageId
            })
          })
          idOf.set(id, messageId)
        }

        const directory = await mkdtemp(join(tmpdir(), 'bus-google-pubsub-'))
        const report = join(directory, 'replayed')
        const exit = await runUntilKilled(
          join(__dirname, 'test/interrupted-replay.mts'),
          {
            PUBSUB_EMULATOR_HOST: emulatorHost,
            PROJECT_ID: projectId,
            QUEUE_NAME: queueName,
            REPLAY_REPORT: report,
            REPLAY_KILL_AFTER_MS: String(delay)
          }
        )
        const told = (await readFile(report, 'utf8')).trim().split('\n')
        await rm(directory, { recursive: true })
        expect(exit).toEqual('SIGKILL')

        const path = (name: string) =>
          `projects/${projectId}/subscriptions/${queueName}.${name}`
        const idsIn = (messages: GooglePubSubMessage[]) =>
          messages.map(({ attributes }) => attributes.messageId)
        const replayed = idsIn(await takeAll(pubsub, path('queue')))
        // Pub/Sub puts back what the process held once a minute has passed
        const left = new Set<string>()
        const isFound = (id: string) => left.has(id) || replayed.includes(id)
        while (!messageIds.every(isFound)) {
          idsIn(await takeAll(pubsub, path('dlq'))).forEach(id => left.add(id))
        }
        expect(new Set(replayed).size).toEqual(replayed.length)
        // Only the one it was replaying can be in both
        const inBoth = replayed.filter(messageId => left.has(messageId))
        expect([[], [idOf.get(told.at(-1)!)]]).toContainEqual(inBoth)
      },
      150_000
    )
  })
})
