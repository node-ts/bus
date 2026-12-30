import {
  Bus,
  BusInstance,
  handlerFor,
  InMemoryPersistence,
  ParkedOutgoingMessage,
  ResourcesNotProvisioned,
  Transport
} from '@node-ts/bus-core'
import { defineEvent } from '@node-ts/bus-messages'
import { setTimeout as elapse } from 'node:timers/promises'
import { inspect } from 'node:util'
import { messageTypes, TestCommand } from './helpers'
import { RecordingLogger } from './recording-logger'

/**
 * Never provisioned, so it has no topic
 */
const TestUnprovisionedEvent = defineEvent(
  '@node-ts/bus-test/test-unprovisioned-event'
)<{ value: string }>()

const SECRET = 'a-value-that-must-not-be-logged'

const POLL_INTERVAL_MS = 50

/**
 * A suite of tests of what a transport with a topic or exchange for each message (`hasMessageTopics`) does with a message
 * whose topic wasn't provisioned.
 *
 * It checks that:
 *   - sending one rejects with `ResourcesNotProvisioned`, which names the message and `withSentMessages()`, and holds
 *     nothing of what's in the message
 *   - one that was stored in the outbox stays there, isn't parked, and the same error is logged
 * @param createTransport Creates a transport. It's called for each bus, and they can all use the same queue.
 */
export const messageTopicTests = (createTransport: () => Transport): void => {
  jest.setTimeout(60_000)

  describe('when the topic of a message was not provisioned', () => {
    const event = TestUnprovisionedEvent({ value: SECRET })
    const options = {
      correlationId: SECRET,
      attributes: { secret: SECRET },
      stickyAttributes: { secret: SECRET }
    }
    let logger: RecordingLogger
    let bus: BusInstance

    const configure = () => {
      logger = new RecordingLogger()
      return Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(createTransport())
        .withLogger(logger.factory)
        .withInterruptSignals([])
    }

    describe('and it is sent', () => {
      let error: ResourcesNotProvisioned

      beforeAll(async () => {
        bus = configure().asSendOnly().build()
        await bus.initialize()
        error = (await bus
          .publish(event, options)
          .catch((e: unknown) => e)) as ResourcesNotProvisioned
      })

      afterAll(async () => bus.dispose())

      it('should reject with ResourcesNotProvisioned, naming the message', () => {
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error.messageName).toEqual(event.$name)
        expect(error.message).toContain(`can't send ${event.$name}`)
        expect(error.missingResources).toHaveLength(1)
      })

      it('should say how to provision it', () => {
        expect(error.help).toContain('withSentMessages()')
        expect(error.help).toContain('bus provision')
      })

      it('should not hold what is in the message', () => {
        const everything = inspect(error, { depth: null, showHidden: true })
        expect(everything).not.toContain(SECRET)
      })
    })

    describe('and it is stored in the outbox', () => {
      let logs: string[]
      let parked: ParkedOutgoingMessage[]

      beforeAll(async () => {
        bus = configure()
          .withPersistence(new InMemoryPersistence())
          .withOutbox()
          .withDelayedDelivery({ parkAfterRefusals: 1 })
          .withHandler(handlerFor(TestCommand, () => undefined))
          .build()
        await bus.provision()
        await bus.initialize()
        await bus.start()
        await bus.transaction(async ctx => ctx.publish(event, options))
        // The first is of the send after the commit, and the second of the dispatcher's
        do {
          await elapse(POLL_INTERVAL_MS)
          logs = logger.holding(`can't send ${event.$name}`)
        } while (logs.length < 2)
        // Once the bus has stopped, whatever counts as a refusal was recorded
        await bus.stop()
        parked = await bus.listParkedMessages()
      })

      afterAll(async () => bus.dispose())

      it('should log how to provision it each time it fails', () => {
        for (const log of logs) {
          expect(log).toContain('withSentMessages()')
          expect(log).not.toContain(SECRET)
        }
      })

      it('should not park it', () => {
        expect(parked).toEqual([])
      })
    })
  })
}
