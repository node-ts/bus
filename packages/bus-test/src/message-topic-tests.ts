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

const TestProvisionedEvent = defineEvent(
  '@node-ts/bus-test/test-provisioned-event'
)()

const SECRET = 'a-value-that-must-not-be-logged'

const POLL_INTERVAL_MS = 50

/**
 * How long to wait for the bus to log that it couldn't send the stored message, twice
 */
const LOG_TIMEOUT_MS = 30_000

/**
 * A suite of tests of what a transport with a topic or exchange for each message (`hasMessageTopics`) does with a message
 * whose topic wasn't provisioned.
 *
 * It checks that:
 *   - sending one rejects with an error that names the message and `withSentMessages()`, in its text or its `help`, and holds
 *     nothing of what's in the message. A new transport throws `ResourcesNotProvisioned`.
 *   - one that was stored in the outbox stays there, isn't parked, and the same error is logged
 *   - with `withResourceVerification({ sentMessages: true })`, a bus that lists one doesn't start, whether it only sends or
 *     not, and starts once it's provisioned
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
      let error: Error & { help?: string }

      beforeAll(async () => {
        bus = configure().asSendOnly().build()
        await bus.initialize()
        error = (await bus
          .publish(event, options)
          .catch((e: unknown) => e)) as Error
      })

      afterAll(async () => bus.dispose())

      it('should reject with an error that names the message', () => {
        expect(error).toBeInstanceOf(Error)
        expect(error.message).toContain(`can't send ${event.$name}`)
      })

      it('should say how to provision it', () => {
        const text = `${error.message} ${error.help ?? ''}`
        expect(text).toContain('withSentMessages()')
        expect(text).toContain('bus provision')
      })

      it('should not hold what is in the message', () => {
        const everything = inspect(error, { depth: null, showHidden: true })
        expect(everything).not.toContain(SECRET)
      })
    })

    describe('and the bus lists it, and checks the messages it sends', () => {
      const verified = () =>
        configure().withResourceVerification({ sentMessages: true })

      it.each([
        [
          'a bus that only sends',
          () => verified().withSentMessages(TestUnprovisionedEvent).asSendOnly()
        ],
        [
          'a bus that receives',
          () =>
            verified()
              .withSentMessages(TestUnprovisionedEvent)
              .withHandler(handlerFor(TestCommand, () => undefined))
        ]
      ])('should not start %s, naming the topic', async (_name, create) => {
        // Everything but the topic of the listed message
        const provisioned = configure()
          .withHandler(handlerFor(TestCommand, () => undefined))
          .build()
        await provisioned.provision()
        await provisioned.dispose()

        bus = create().build()
        const error: unknown = await bus.initialize().catch((e: unknown) => e)
        await bus.dispose()
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        const { missingResources, help } = error as ResourcesNotProvisioned
        expect(missingResources).toEqual([
          expect.stringContaining('test-unprovisioned-event')
        ])
        expect(help).toContain('bus provision')
      })

      it('should start once every topic is provisioned', async () => {
        const create = () =>
          verified()
            .withSentMessages(TestProvisionedEvent)
            .withHandler(handlerFor(TestCommand, () => undefined))
            .build()
        const provisioned = create()
        await provisioned.provision()
        await provisioned.dispose()

        bus = create()
        await expect(bus.initialize()).resolves.toBeUndefined()
        await bus.publish(TestProvisionedEvent())
        await bus.dispose()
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
        const deadline = Date.now() + LOG_TIMEOUT_MS
        do {
          await elapse(POLL_INTERVAL_MS)
          logs = logger.holding(`can't send ${event.$name}`)
        } while (logs.length < 2 && Date.now() < deadline)
        // Once the bus has stopped, whatever counts as a refusal was recorded
        await bus.stop()
        parked = await bus.listParkedMessages()
      })

      afterAll(async () => bus.dispose())

      it('should log how to provision it each time it fails', () => {
        expect(logs.length).toBeGreaterThanOrEqual(2)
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
