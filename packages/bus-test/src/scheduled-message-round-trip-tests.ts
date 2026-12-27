import {
  Bus,
  BusInstance,
  deadLetter,
  handlerFor,
  InMemoryMessage,
  InMemoryQueue,
  Logger,
  OutgoingMessage,
  Persistence,
  TransportMessage
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import {
  messageTypes,
  TestCommand,
  TestCustomer,
  TestGeoPoint,
  TestOrderLine,
  TestRoundTripCommand
} from './helpers'
import { createTestRoundTripCommand } from './message-round-trip-cases'

/**
 * Far enough ahead that a running bus never finds the suite's stored messages due, since it claims them at the
 * current time. The store tests claim at explicit times from here.
 */
const STORE_TEST_EPOCH = Date.parse('2900-01-01T00:00:00.000Z')

const LEASE_MS = 10_000

const MAX_LEASE_MS = 3 * LEASE_MS

/**
 * How long a message stored with a lease is held for. Long enough that the suite's running bus never claims it.
 */
const STORED_LEASE_MS = 60_000

/**
 * How long a test waits for scheduled messages to be sent
 */
const TIMEOUT_MS = 20_000

const at = (offsetMs: number): Date => new Date(STORE_TEST_EPOCH + offsetMs)

const createOutgoingMessage = (
  dueAt: Date,
  kind: OutgoingMessage['kind'] = 'send'
): OutgoingMessage => {
  const id = randomUUID()
  return {
    id,
    kind,
    message: {
      $name: TestCommand.NAME,
      $version: 1,
      value: 'scheduled',
      date: '2020-01-02T03:04:05.006Z',
      nested: { 'dotted.key': 1, $dollarKey: [{ '%percent': true }] }
    },
    attributes: {
      correlationId: randomUUID(),
      messageId: id,
      sentAt: '2026-01-01T00:00:00.000Z',
      attributes: { tenant: 'a', count: 2, flag: true },
      stickyAttributes: { workflowId: randomUUID() }
    },
    headers: { 'x-tenant': 'a', 'x-count': 3, 'x-flag': false },
    dueAt
  }
}

const createReply = (dueAt: Date): OutgoingMessage => ({
  ...createOutgoingMessage(dueAt, 'reply'),
  destination: 'requester-queue'
})

interface ReceivedRoundTrip {
  message: TestRoundTripCommand
  attributes: MessageAttributes
  transportMessage: TransportMessage<InMemoryMessage>
  receivedAt: number
}

/**
 * A suite that checks a persistence stores messages sent with `deliverAfter` or `deliverAt`: it calls
 * `storeOutgoingMessages`, `claimDueOutgoingMessages`, `deleteOutgoingMessages` and `releaseOutgoingMessages` directly, then schedules
 * messages through buses that use the persistence, and checks each arrives once, when it's due, with its attributes,
 * headers and nested types. The first bus provisions with `bus.provision()`, and every bus then initializes without
 * provisioning, so `initialize()` only checks that what `provision()` created exists.
 *
 * The suite stores messages due in the year 2900, and deletes them as it goes. Give it a persistence on its own
 * database or schema, since a running bus that shares the store with it could send its scheduled messages.
 * @param persistence A fully configured persistence that's the subject under test. It's disposed when the suite's
 * buses are disposed, unless another bus that uses it is still running.
 */
export const scheduledMessageRoundTripTests = (
  persistence: Persistence
): void => {
  const events = new EventEmitter()
  const receivedCommandIds: string[] = []
  let bus: BusInstance

  const store = () => {
    const {
      storeOutgoingMessages,
      claimDueOutgoingMessages,
      deleteOutgoingMessages,
      releaseOutgoingMessages
    } = persistence
    if (
      !storeOutgoingMessages ||
      !claimDueOutgoingMessages ||
      !deleteOutgoingMessages ||
      !releaseOutgoingMessages
    ) {
      throw new Error(
        `${persistence.constructor.name} doesn't implement storeOutgoingMessages, claimDueOutgoingMessages, deleteOutgoingMessages and releaseOutgoingMessages`
      )
    }
    return {
      storeOutgoingMessages: storeOutgoingMessages.bind(persistence),
      claimDueOutgoingMessages: claimDueOutgoingMessages.bind(persistence),
      deleteOutgoingMessages: deleteOutgoingMessages.bind(persistence),
      releaseOutgoingMessages: releaseOutgoingMessages.bind(persistence)
    }
  }

  const claimAt = async (now: Date, replies = false) =>
    store().claimDueOutgoingMessages({
      replies,
      limit: 100,
      leaseMs: LEASE_MS,
      maxLeaseMs: MAX_LEASE_MS,
      now
    })

  const configureBus = () =>
    Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(messageTypes)
      .withTransport(new InMemoryQueue({ receiveTimeoutMs: 100 }))
      .withRecoverability(() => deadLetter())
      .withPersistence(persistence)
      .withHandler(
        handlerFor(TestCommand, (_message, attributes) => {
          receivedCommandIds.push(attributes.messageId!)
          events.emit('command-received')
        })
      )

  describe('when messages are scheduled in the persistence', () => {
    beforeAll(async () => {
      bus = configureBus()
        .withMiddleware({
          outgoing: async (context, next) => {
            context.headers['x-scheduled'] = 'yes'
            await next()
          }
        })
        .withHandler(
          handlerFor(TestRoundTripCommand, (message, attributes) => {
            const received: ReceivedRoundTrip = {
              message,
              attributes,
              transportMessage:
                bus.getHandlingContext() as TransportMessage<InMemoryMessage>,
              receivedAt: Date.now()
            }
            events.emit('round-trip-received', received)
          })
        )
        .build()
      // Provisioned as a deploy would, so initialize() only checks the outgoing messages are stored somewhere
      await bus.provision()
      await bus.initialize()
      await bus.start()
    })

    afterAll(async () => bus.dispose())

    describe('and a stored message is not yet due', () => {
      const outgoingMessage = createOutgoingMessage(at(1_000))
      let claimed: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        claimed = await claimAt(at(999))
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should not claim it', () => {
        expect(claimed.map(m => m.id)).not.toContain(outgoingMessage.id)
      })
    })

    describe('and a stored message is due', () => {
      const outgoingMessage = createOutgoingMessage(at(0), 'publish')
      let duplicateIds: string[]
      let claimed: OutgoingMessage | undefined

      beforeAll(async () => {
        duplicateIds = await store().storeOutgoingMessages([outgoingMessage])
        claimed = (await claimAt(at(0))).find(m => m.id === outgoingMessage.id)
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should report no duplicates when storing it', () => {
        expect(duplicateIds).toEqual([])
      })

      it('should claim it as it was stored, on its first attempt', () => {
        expect(claimed).toEqual({ ...outgoingMessage, attempts: 1 })
      })

      it('should return its due time as a Date', () => {
        expect(claimed!.dueAt).toBeInstanceOf(Date)
      })
    })

    describe('and a stored reply is due', () => {
      const outgoingMessage = createReply(at(0))
      let claimed: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        claimed = (await claimAt(at(0), true)).find(
          m => m.id === outgoingMessage.id
        )
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should claim it with its destination', () => {
        expect(claimed).toEqual({ ...outgoingMessage, attempts: 1 })
      })
    })

    describe('and a claimed message is claimed again while its lease holds', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedAgain: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await claimAt(at(0))
        claimedAgain = await claimAt(at(LEASE_MS - 1))
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should not claim it', () => {
        expect(claimedAgain.map(m => m.id)).not.toContain(outgoingMessage.id)
      })
    })

    describe('and a claimed message is claimed again after its lease ends', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedAgain: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await claimAt(at(0))
        claimedAgain = (await claimAt(at(LEASE_MS))).find(
          m => m.id === outgoingMessage.id
        )
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should claim it again, counting the attempt', () => {
        expect(claimedAgain?.attempts).toEqual(2)
      })
    })

    describe('and a message is claimed for the second time', () => {
      // The second claim, at LEASE_MS, leases it for twice as long
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedBeforeLeaseEnds: OutgoingMessage[]
      let claimedAfterLeaseEnds: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await claimAt(at(0))
        await claimAt(at(LEASE_MS))
        claimedBeforeLeaseEnds = await claimAt(at(3 * LEASE_MS - 1))
        claimedAfterLeaseEnds = await claimAt(at(3 * LEASE_MS))
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should lease it for its lease times its attempts', () => {
        expect(claimedBeforeLeaseEnds.map(m => m.id)).not.toContain(
          outgoingMessage.id
        )
        expect(claimedAfterLeaseEnds.map(m => m.id)).toContain(
          outgoingMessage.id
        )
      })
    })

    describe('and a message keeps being claimed', () => {
      // Its fourth claim, at 6 leases, would lease it for 4 leases, but the lease is capped at MAX_LEASE_MS
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedBeforeCappedLeaseEnds: OutgoingMessage[]
      let claimedAfterCappedLeaseEnds: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await claimAt(at(0))
        await claimAt(at(LEASE_MS))
        await claimAt(at(3 * LEASE_MS))
        await claimAt(at(6 * LEASE_MS))
        claimedBeforeCappedLeaseEnds = await claimAt(
          at(6 * LEASE_MS + MAX_LEASE_MS - 1)
        )
        claimedAfterCappedLeaseEnds = (
          await claimAt(at(6 * LEASE_MS + MAX_LEASE_MS))
        ).find(m => m.id === outgoingMessage.id)
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should lease it for no longer than the longest lease', () => {
        expect(claimedBeforeCappedLeaseEnds.map(m => m.id)).not.toContain(
          outgoingMessage.id
        )
        expect(claimedAfterCappedLeaseEnds?.attempts).toEqual(5)
      })
    })

    describe('and a message is stored with a lease', () => {
      // A lease runs from when it's stored, by the store's clock, so this message is due now rather than in 2900.
      // The suite's bus claims at the current time, so it doesn't claim it while the lease holds.
      const outgoingMessage = createOutgoingMessage(
        new Date(Date.now() - 1_000)
      )
      let claimedWhileLeased: OutgoingMessage[]
      let claimedAfterLease: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([
          { ...outgoingMessage, leaseMs: STORED_LEASE_MS }
        ])
        claimedWhileLeased = await claimAt(new Date(Date.now() + 1_000))
        claimedAfterLease = (
          await claimAt(new Date(Date.now() + 2 * STORED_LEASE_MS))
        ).find(m => m.id === outgoingMessage.id)
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should not claim it until the lease ends', () => {
        expect(claimedWhileLeased.map(m => m.id)).not.toContain(
          outgoingMessage.id
        )
      })

      it('should claim it once the lease ends, without the lease', () => {
        expect(claimedAfterLease).toEqual({ ...outgoingMessage, attempts: 1 })
      })
    })

    describe('and a message stored with a lease is released with no attempts', () => {
      const outgoingMessage = createOutgoingMessage(
        new Date(Date.now() - 1_000)
      )
      let claimed: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([
          { ...outgoingMessage, leaseMs: STORED_LEASE_MS }
        ])
        await store().releaseOutgoingMessages([
          { id: outgoingMessage.id, attempts: 0 }
        ])
        claimed = (await claimAt(new Date(Date.now() + 1_000))).find(
          m => m.id === outgoingMessage.id
        )
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should be claimable straight away, on its first attempt', () => {
        expect(claimed).toEqual({ ...outgoingMessage, attempts: 1 })
      })
    })

    describe('and a claimed message is released', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedAgain: OutgoingMessage | undefined

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await claimAt(at(0))
        await store().releaseOutgoingMessages([
          { id: outgoingMessage.id, attempts: 1 },
          { id: randomUUID(), attempts: 1 }
        ])
        claimedAgain = (await claimAt(at(0))).find(
          m => m.id === outgoingMessage.id
        )
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it('should be claimable straight away, as if it had not been claimed', () => {
        expect(claimedAgain?.attempts).toEqual(1)
      })
    })

    describe('and a message is released after another process claimed it again', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimedAfterStaleRelease: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        // The first claim's lease ends, and another process claims it
        await claimAt(at(0))
        await claimAt(at(LEASE_MS))
        // The first process releases it late, for its own claim
        await store().releaseOutgoingMessages([
          { id: outgoingMessage.id, attempts: 1 }
        ])
        claimedAfterStaleRelease = await claimAt(at(LEASE_MS))
      })

      afterAll(async () => store().deleteOutgoingMessages([outgoingMessage.id]))

      it("should leave the other process' claim alone", () => {
        expect(claimedAfterStaleRelease.map(m => m.id)).not.toContain(
          outgoingMessage.id
        )
      })
    })

    describe('and a stored message is deleted', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      let claimed: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        await store().deleteOutgoingMessages([outgoingMessage.id, randomUUID()])
        claimed = await claimAt(at(0))
      })

      it('should not claim it', () => {
        expect(claimed.map(m => m.id)).not.toContain(outgoingMessage.id)
      })
    })

    describe('and a message is stored twice', () => {
      const outgoingMessage = createOutgoingMessage(at(0))
      const other = createOutgoingMessage(at(0))
      let duplicateIds: string[]
      let claimed: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([outgoingMessage])
        duplicateIds = await store().storeOutgoingMessages([
          other,
          { ...outgoingMessage, headers: { 'x-tenant': 'b' } }
        ])
        claimed = (await claimAt(at(0))).filter(
          m => m.id === outgoingMessage.id
        )
      })

      afterAll(async () =>
        store().deleteOutgoingMessages([outgoingMessage.id, other.id])
      )

      it('should report its id as a duplicate', () => {
        expect(duplicateIds).toEqual([outgoingMessage.id])
      })

      it('should keep the first one it stored', () => {
        expect(claimed).toHaveLength(1)
        expect(claimed[0].headers).toEqual(outgoingMessage.headers)
      })
    })

    describe('and more messages are due than the claim limit', () => {
      const outgoingMessages = [
        createOutgoingMessage(at(2)),
        createOutgoingMessage(at(0)),
        createOutgoingMessage(at(1))
      ]
      let claimed: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages(outgoingMessages)
        claimed = await store().claimDueOutgoingMessages({
          replies: false,
          limit: 2,
          leaseMs: LEASE_MS,
          maxLeaseMs: MAX_LEASE_MS,
          now: at(10)
        })
      })

      afterAll(async () =>
        store().deleteOutgoingMessages(outgoingMessages.map(m => m.id))
      )

      it('should claim the earliest due up to the limit', () => {
        expect(claimed.map(m => m.id)).toEqual([
          outgoingMessages[1].id,
          outgoingMessages[2].id
        ])
      })
    })

    describe('and more replies than the claim limit are due before other messages', () => {
      const replies = [0, 1, 2].map(offset => createReply(at(offset)))
      const others = [
        createOutgoingMessage(at(3), 'send'),
        createOutgoingMessage(at(4), 'publish')
      ]
      let claimedOthers: OutgoingMessage[]
      let claimedReplies: OutgoingMessage[]
      let claimedAgain: OutgoingMessage[]

      beforeAll(async () => {
        const claim = async (replies: boolean) =>
          store().claimDueOutgoingMessages({
            replies,
            limit: 2,
            leaseMs: LEASE_MS,
            maxLeaseMs: MAX_LEASE_MS,
            now: at(10)
          })
        await store().storeOutgoingMessages([...replies, ...others])
        claimedOthers = await claim(false)
        claimedReplies = await claim(true)
        claimedAgain = await claim(false)
      })

      afterAll(async () =>
        store().deleteOutgoingMessages([...replies, ...others].map(m => m.id))
      )

      it('should claim only the other messages when it claims those', () => {
        expect(claimedOthers).toEqual(
          others.map(message => ({ ...message, attempts: 1 }))
        )
      })

      it('should claim only the replies when it claims those, up to the limit', () => {
        expect(claimedReplies).toEqual(
          replies.slice(0, 2).map(reply => ({ ...reply, attempts: 1 }))
        )
      })

      it('should not claim a reply when no other messages are left', () => {
        expect(claimedAgain).toEqual([])
      })
    })

    describe('and more other messages than the claim limit are due before a reply', () => {
      const others = [0, 1, 2].map(offset => createOutgoingMessage(at(offset)))
      const reply = createReply(at(3))
      let claimed: OutgoingMessage[]

      beforeAll(async () => {
        await store().storeOutgoingMessages([...others, reply])
        claimed = await store().claimDueOutgoingMessages({
          replies: true,
          limit: 2,
          leaseMs: LEASE_MS,
          maxLeaseMs: MAX_LEASE_MS,
          now: at(10)
        })
      })

      afterAll(async () =>
        store().deleteOutgoingMessages([...others, reply].map(m => m.id))
      )

      it('should claim only the reply', () => {
        expect(claimed).toEqual([{ ...reply, attempts: 1 }])
      })
    })

    describe.each([
      ['sends', false],
      ['replies', true]
    ])('and several claims of %s run at once', (_name, replies) => {
      const outgoingMessages = Array.from({ length: 20 }, (_, i) =>
        replies ? createReply(at(i)) : createOutgoingMessage(at(i))
      )
      let claimedIds: string[]

      beforeAll(async () => {
        await store().storeOutgoingMessages(outgoingMessages)
        const claims = await Promise.all(
          [1, 2, 3, 4].map(async () =>
            store().claimDueOutgoingMessages({
              replies,
              limit: 10,
              leaseMs: LEASE_MS,
              maxLeaseMs: MAX_LEASE_MS,
              now: at(100)
            })
          )
        )
        const storedIds = new Set(outgoingMessages.map(m => m.id))
        claimedIds = claims
          .flat()
          .map(m => m.id)
          .filter(id => storedIds.has(id))
      })

      afterAll(async () =>
        store().deleteOutgoingMessages(outgoingMessages.map(m => m.id))
      )

      it('should claim each message once', () => {
        expect(claimedIds).toHaveLength(outgoingMessages.length)
        expect(new Set(claimedIds).size).toEqual(outgoingMessages.length)
      })
    })

    describe('and a message with nested types is sent with deliverAfter', () => {
      const deliverAfter = 1_000
      const sent = createTestRoundTripCommand()
      const correlationId = randomUUID()
      let sentAt: number
      let received: ReceivedRoundTrip

      beforeAll(async () => {
        const receivedEvent = once(events, 'round-trip-received')
        sentAt = Date.now()
        await bus.send(sent, {
          deliverAfter,
          correlationId,
          attributes: { attribute1: 'a' },
          stickyAttributes: { sticky1: 'b' }
        })
        ;[received] = (await receivedEvent) as [ReceivedRoundTrip]
      }, TIMEOUT_MS)

      it('should not deliver it before it is due', () => {
        expect(received.receivedAt).toBeGreaterThanOrEqual(
          sentAt + deliverAfter
        )
      })

      it('should keep its correlation id, attributes and sticky attributes', () => {
        expect(received.attributes).toMatchObject({
          correlationId,
          attributes: { attribute1: 'a' },
          stickyAttributes: { sticky1: 'b' }
        })
      })

      it('should keep the headers set by outgoing middleware', () => {
        expect(received.transportMessage.raw.headers).toEqual({
          'x-scheduled': 'yes'
        })
      })

      it('should restore its nested types', () => {
        const { message } = received
        expect(message).toBeInstanceOf(TestRoundTripCommand)
        expect(message.placedAt).toBeInstanceOf(Date)
        expect(message.placedAt.getTime()).toEqual(sent.placedAt.getTime())
        expect(message.customer).toBeInstanceOf(TestCustomer)
        expect(message.customer.address.location).toBeInstanceOf(TestGeoPoint)
        expect(message.lines[0]).toBeInstanceOf(TestOrderLine)
        expect(message.linesBySku).toBeInstanceOf(Map)
        expect(message.tags).toEqual(sent.tags)
      })
    })

    describe('and several buses that use the persistence are running', () => {
      const messageCount = 20
      let otherBuses: BusInstance[]
      let sentIds: string[]

      beforeAll(async () => {
        otherBuses = [configureBus().build(), configureBus().build()]
        for (const otherBus of otherBuses) {
          await otherBus.initialize()
          await otherBus.start()
        }

        receivedCommandIds.length = 0
        const allReceived = new Promise<void>(resolve => {
          const onReceived = () => {
            if (receivedCommandIds.length >= messageCount) {
              events.off('command-received', onReceived)
              resolve()
            }
          }
          events.on('command-received', onReceived)
        })
        sentIds = Array.from({ length: messageCount }, () => randomUUID())
        for (const messageId of sentIds) {
          await bus.send(new TestCommand('scheduled', new Date()), {
            deliverAfter: 500,
            messageId
          })
        }
        await allReceived
        // Give a duplicate time to arrive
        await new Promise(resolve => setTimeout(resolve, 1_500))
      }, TIMEOUT_MS)

      afterAll(async () => {
        for (const otherBus of otherBuses) {
          await otherBus.dispose()
        }
      })

      it('should send each message once', () => {
        expect([...receivedCommandIds].sort()).toEqual([...sentIds].sort())
      })
    })
  })
}
