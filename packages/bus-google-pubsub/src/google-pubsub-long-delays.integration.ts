import { BusInstance, handlerFor } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { GooglePubSubTransport } from './google-pubsub-transport'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll
} from './test'

// Rather than 10 minutes
jest.mock('./max-hold', () => ({ MAX_HOLD_MS: 1_000 }))

jest.setTimeout(120_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const DelayedCommand = defineCommand(
  '@node-ts/bus-google-pubsub/delayed-command'
)<{ value: string }>()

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
        pubsub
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
})
