import {
  BusInstance,
  createMessageFailure,
  handlerFor,
  ResourcesNotProvisioned,
  TransportMessage
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { UnreliableServer } from '@node-ts/bus-test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { GooglePubSubMessage } from './google-pubsub-message'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll,
  emulatorAddress
} from './test'

jest.setTimeout(60_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const MESSAGE_COUNT = 40
const BODY_BYTES = 500_000
const LEASE_SECONDS = 4

const LargeCommand = defineCommand('@node-ts/bus-google-pubsub/large-command')<{
  body: string
}>()

setFlagsFromString('--expose_gc')
const collectGarbage = runInNewContext('gc') as () => void

/**
 * How many bodies of messages may be in memory by chance, such as those of requests that have just ended
 */
const TOLERANCE = 5

/**
 * How many bodies of messages stay in memory, about
 * @param expected how many are expected. While there are more, it looks again, since memory isn't always freed at once.
 */
const countBodies = async (expected = 0): Promise<number> => {
  let count = Infinity
  for (let i = 0; i < 25 && count >= expected + TOLERANCE; i++) {
    await new Promise(resolve => setTimeout(resolve, 200))
    collectGarbage()
    count = Math.round(process.memoryUsage().arrayBuffers / BODY_BYTES)
  }
  return count
}

/**
 * Reads until there's a message
 */
const readNext = async (
  transport: GooglePubSubTransport
): Promise<TransportMessage<GooglePubSubMessage>> => {
  while (true) {
    const message = await transport.readNextMessage()
    if (message) {
      return message
    }
  }
}

describe('GooglePubSubTransport', () => {
  let sut: GooglePubSubTransport
  let bus: BusInstance
  let bodiesBefore: number

  /**
   * Creates a service with a backlog of large messages
   */
  const createBacklog = async (
    queueName: string,
    client = pubsub
  ): Promise<void> => {
    sut = new GooglePubSubTransport(
      {
        queueName,
        deadLetterQueueName: queueName,
        projectId,
        ackDeadlineSeconds: LEASE_SECONDS
      },
      client
    )
    bus = configureBus(sut)
      .withHandler(
        handlerFor(LargeCommand, async () => {
          await new Promise(resolve => setTimeout(resolve, 20))
        })
      )
      .withAutoProvision()
      .build()
    await bus.initialize()
    const body = 'x'.repeat(BODY_BYTES)
    for (let i = 0; i < MESSAGE_COUNT; i++) {
      await bus.send(LargeCommand({ body }))
    }
    bodiesBefore = await countBodies()
  }

  const readBacklog = async (): Promise<
    TransportMessage<GooglePubSubMessage>[]
  > => {
    const messages = []
    while (messages.length < MESSAGE_COUNT) {
      messages.push(await readNext(sut))
    }
    return messages
  }

  /**
   * Settles messages at once
   * @returns the errors of those that can't be
   */
  const settleAll = async (
    messages: TransportMessage<GooglePubSubMessage>[],
    settle: (message: TransportMessage<GooglePubSubMessage>) => Promise<void>
  ): Promise<unknown[]> => {
    const results = await Promise.allSettled(messages.map(settle))
    return results.flatMap(result =>
      result.status === 'rejected' ? [result.reason as unknown] : []
    )
  }

  afterAll(async () => {
    await deleteAll(pubsub)
    await pubsub.close()
  })

  describe('when it stops, and puts back what it had read ahead', () => {
    let bodiesAfter: number

    beforeAll(async () => {
      await createBacklog('memory-stopped')
      for (let i = 0; i < 4; i++) {
        await bus.start()
        await new Promise(resolve => setTimeout(resolve, 150))
        await bus.stop()
      }
      bodiesAfter = await countBodies(bodiesBefore)
    })

    afterAll(async () => bus.dispose())

    it('should let go of the messages', () => {
      expect(bodiesAfter - bodiesBefore).toBeLessThan(TOLERANCE)
    })
  })

  describe('when messages are set aside', () => {
    let bodiesAfter: number

    beforeAll(async () => {
      await createBacklog('memory-set-aside')
      await sut.start()
      for (let i = 0; i < MESSAGE_COUNT; i++) {
        await sut.setAside(await readNext(sut), 60_000)
      }
      await sut.stop()
      bodiesAfter = await countBodies(bodiesBefore)
    })

    afterAll(async () => bus.dispose())

    it('should let go of them', () => {
      expect(bodiesAfter - bodiesBefore).toBeLessThan(TOLERANCE)
    })
  })

  describe("when messages can't be dead-lettered", () => {
    let bodiesAfter: number
    let errors: unknown[]

    beforeAll(async () => {
      const queueName = 'memory-refused'
      await createBacklog(queueName)
      await pubsub.subscription(`${queueName}.dlq`).delete()
      await sut.start()
      const failure = createMessageFailure(new Error('fails'), {
        failedAttempts: 1,
        endpoint: queueName,
        messageId: undefined
      })
      errors = await settleAll(await readBacklog(), async message =>
        sut.fail(message, failure)
      )
      await sut.stop()
      bodiesAfter = await countBodies(bodiesBefore)
    })

    afterAll(async () => bus.dispose())

    it('should let go of them, for Pub/Sub to deliver again', () => {
      expect(errors).toHaveLength(MESSAGE_COUNT)
      expect(errors[0]).toBeInstanceOf(ResourcesNotProvisioned)
      expect(bodiesAfter - bodiesBefore).toBeLessThan(TOLERANCE)
    })
  })

  describe("when messages can't be renewed before they're retried", () => {
    let bodiesAfter: number
    let errors: unknown[]
    const server = new UnreliableServer(emulatorAddress())

    beforeAll(async () => {
      await createBacklog(
        'memory-outage',
        createEmulatorClient(projectId, await server.listen())
      )
      await sut.start()
      const messages = await readBacklog()
      // Until so much of the lease is over that they're renewed first
      await new Promise(resolve => setTimeout(resolve, LEASE_SECONDS * 550))
      server.mode = 'down'
      server.drop()
      errors = await settleAll(messages.splice(0), async message =>
        sut.returnMessage(message, 0)
      )
      await sut.stop()
      bodiesAfter = await countBodies(bodiesBefore)
    })

    afterAll(async () => {
      server.mode = 'up'
      await bus.dispose()
      await server.close()
    })

    it('should let go of them, for Pub/Sub to deliver again', () => {
      expect(errors).toHaveLength(MESSAGE_COUNT)
      expect(bodiesAfter - bodiesBefore).toBeLessThan(TOLERANCE)
    })
  })
})
