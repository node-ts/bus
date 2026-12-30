import {
  OutgoingMessage,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery,
  Persistence
} from '@node-ts/bus-core'
import { randomUUID } from 'node:crypto'
import { TestCommand } from './helpers'
import {
  at,
  createOutgoingMessage,
  createReply,
  LEASE_MS,
  MAX_LEASE_MS
} from './stored-messages'

const REFUSED = { name: 'EndpointNotFound', message: 'Found no queue' }
const REFUSED_AGAIN = { name: 'MessageNotSendable', message: 'Too large' }

const FAR_FUTURE = new Date('9999-01-01T00:00:00.000Z')

/**
 * Checks that a persistence counts refusals, and parks, lists, replays and removes messages. No bus may be claiming from
 * it meanwhile.
 * @param persistence a persistence that's initialized and implements the four methods that park messages
 */
export const outgoingMessageParkingTests = (persistence: Persistence): void => {
  const sut = persistence as Required<Persistence>
  const stored: string[] = []

  const store = async (...messages: OutgoingMessage[]): Promise<void> => {
    stored.push(...messages.map(({ id }) => id))
    await sut.storeOutgoingMessages(messages)
  }

  const claimAt = async (
    now: Date | undefined,
    replies = false
  ): Promise<OutgoingMessage[]> =>
    sut.claimDueOutgoingMessages({
      replies,
      limit: 100,
      leaseMs: LEASE_MS,
      maxLeaseMs: MAX_LEASE_MS,
      ...(now ? { now } : {})
    })

  const refuse = async (
    { id }: OutgoingMessage,
    attempts: number,
    limit: number,
    error = REFUSED
  ): Promise<string[]> =>
    sut.recordRefusedOutgoingMessages([{ id, attempts, error }], limit)

  /**
   * Stores messages, and has each refused once with a limit of one
   */
  const park = async (...messages: OutgoingMessage[]): Promise<void> => {
    await store(...messages)
    await claimAt(at(0))
    await claimAt(at(0), true)
    await sut.recordRefusedOutgoingMessages(
      messages.map(({ id }) => ({ id, attempts: 1, error: REFUSED })),
      1
    )
  }

  const list = async (
    query: Partial<ParkedOutgoingMessagesQuery> = {}
  ): Promise<ParkedOutgoingMessage[]> =>
    sut.listParkedOutgoingMessages({ limit: 100, ...query })

  const idsOf = (messages: { id: string }[]): string[] =>
    messages.map(({ id }) => id)

  afterAll(async () => sut.deleteOutgoingMessages(stored))

  describe('and a message is refused fewer times than the limit', () => {
    const message = createOutgoingMessage(at(0))
    let parked: string[]
    let claimedWhileLeased: OutgoingMessage[]
    let claimedAfterLease: OutgoingMessage[]

    beforeAll(async () => {
      await store(message)
      await claimAt(at(0))
      parked = await refuse(message, 1, 2)
      claimedWhileLeased = await claimAt(at(LEASE_MS - 1))
      claimedAfterLease = await claimAt(at(LEASE_MS))
    })

    afterAll(async () => sut.deleteOutgoingMessages([message.id]))

    it('should not park it', () => {
      expect(parked).toEqual([])
    })

    it('should keep its lease, and claim it as it was stored after that', () => {
      expect(claimedWhileLeased).toEqual([])
      expect(claimedAfterLease).toEqual([{ ...message, attempts: 2 }])
    })
  })

  describe.each([
    ['message', createOutgoingMessage(at(0)), false],
    ['reply', createReply(at(0)), true]
  ])('and a %s is refused as often as the limit', (_name, message, isReply) => {
    let parkedByFirst: string[]
    let parkedBySecond: string[]
    let parkedAgain: string[]
    let claimed: OutgoingMessage[]
    let duplicateIds: string[]
    let listed: ParkedOutgoingMessage[]
    let startedAt: number

    beforeAll(async () => {
      startedAt = Date.now()
      await store(message)
      await claimAt(at(0), isReply)
      parkedByFirst = await refuse(message, 1, 2)
      await claimAt(at(LEASE_MS), isReply)
      parkedBySecond = await refuse(message, 2, 2, REFUSED_AGAIN)
      // Another process may still record or release a claim it made before
      parkedAgain = await refuse(message, 2, 2)
      await sut.releaseOutgoingMessages([{ id: message.id, attempts: 1 }])
      claimed = await claimAt(FAR_FUTURE, isReply)
      duplicateIds = await sut.storeOutgoingMessages([message])
      listed = await list()
    })

    afterAll(async () => sut.deleteOutgoingMessages([message.id]))

    it('should park it once', () => {
      expect(parkedByFirst).toEqual([])
      expect(parkedBySecond).toEqual([message.id])
      expect(parkedAgain).toEqual([])
    })

    it('should not claim it, however far ahead', () => {
      expect(claimed).toEqual([])
    })

    it('should keep its id, so the message is not stored again', () => {
      expect(duplicateIds).toEqual([message.id])
    })

    it('should list it with its last error, and without what is in it', () => {
      expect(listed).toEqual([
        {
          id: message.id,
          messageName: TestCommand.NAME,
          kind: message.kind,
          dueAt: message.dueAt,
          parkedAt: expect.any(Date),
          refusals: 2,
          attempts: 2,
          error: REFUSED_AGAIN
        }
      ])
    })

    it('should list when it was parked', () => {
      const { parkedAt } = listed[0]
      // The clock of the store may differ a little from this process'
      expect(Math.abs(parkedAt.getTime() - startedAt)).toBeLessThan(60_000)
    })
  })

  describe('and a refusal is recorded for a claim that is not the latest', () => {
    const message = createOutgoingMessage(at(0))
    let parked: string[]
    let claimedAgain: OutgoingMessage[]

    beforeAll(async () => {
      await store(message)
      await claimAt(at(0))
      await claimAt(at(LEASE_MS))
      parked = await sut.recordRefusedOutgoingMessages(
        [
          { id: message.id, attempts: 1, error: REFUSED },
          { id: randomUUID(), attempts: 1, error: REFUSED }
        ],
        1
      )
      claimedAgain = await claimAt(at(3 * LEASE_MS))
    })

    afterAll(async () => sut.deleteOutgoingMessages([message.id]))

    it('should ignore it', () => {
      expect(parked).toEqual([])
      expect(idsOf(claimedAgain)).toEqual([message.id])
    })
  })

  describe('and several messages are parked', () => {
    const messages = [
      createOutgoingMessage(at(0)),
      createReply(at(0)),
      createOutgoingMessage(at(0), 'publish'),
      createReply(at(0))
    ]
    const other = createOutgoingMessage(at(0))
    other.message = { ...other.message, $name: 'other/message' }
    const notParked = createOutgoingMessage(at(0))
    let pages: ParkedOutgoingMessage[][]

    beforeAll(async () => {
      await store(notParked)
      await park(...messages, other)
      pages = []
      let after: string | undefined
      do {
        const page = await list({ limit: 2, after })
        pages.push(page)
        after = page.at(-1)?.id
      } while (after !== undefined)
    })

    afterAll(async () =>
      sut.deleteOutgoingMessages(idsOf([...messages, other, notParked]))
    )

    it('should list each once, a page at a time', () => {
      expect(pages.map(({ length }) => length)).toEqual([2, 2, 1, 0])
      expect(idsOf(pages.flat()).sort()).toEqual(
        idsOf([...messages, other]).sort()
      )
    })

    it('should list them by id', async () => {
      const ids = [messages[1].id, notParked.id, randomUUID()]
      expect(idsOf(await list({ ids }))).toEqual([messages[1].id])
      expect(await list({ ids: [] })).toEqual([])
    })

    it('should list them by name', async () => {
      expect(idsOf(await list({ messageName: 'other/message' }))).toEqual([
        other.id
      ])
    })
  })

  describe('and parked messages are replayed', () => {
    const message = createOutgoingMessage(new Date(Date.now() - 60_000))
    const notParked = createOutgoingMessage(at(0))
    let replayed: string[]
    let replayedAgain: string[]
    let listed: ParkedOutgoingMessage[]
    let claimed: OutgoingMessage[]
    let parkedByNextRefusal: string[]

    beforeAll(async () => {
      await store(notParked)
      await park(message)
      const ids = [message.id, notParked.id, randomUUID()]
      replayed = await sut.replayParkedOutgoingMessages(ids)
      replayedAgain = await sut.replayParkedOutgoingMessages(ids)
      listed = await list()
      // At the store's own time
      claimed = await claimAt(undefined)
      parkedByNextRefusal = await refuse(message, 2, 2)
    })

    afterAll(async () => sut.deleteOutgoingMessages([message.id, notParked.id]))

    it('should return only the ids of those that were parked', () => {
      expect(replayed).toEqual([message.id])
      expect(replayedAgain).toEqual([])
    })

    it('should not list them any more', () => {
      expect(listed).toEqual([])
    })

    it('should claim them straight away as they were stored, with their attempts kept', () => {
      expect(claimed).toEqual([{ ...message, attempts: 2 }])
    })

    it('should count their refusals from the start again', () => {
      expect(parkedByNextRefusal).toEqual([])
    })
  })

  describe('and parked messages are removed', () => {
    const message = createOutgoingMessage(at(0))
    const notParked = createOutgoingMessage(at(0))
    let removed: string[]
    let listed: ParkedOutgoingMessage[]
    let claimed: OutgoingMessage[]

    beforeAll(async () => {
      await park(message)
      await store(notParked)
      removed = await sut.removeParkedOutgoingMessages([
        message.id,
        notParked.id,
        randomUUID()
      ])
      listed = await list()
      claimed = await claimAt(at(MAX_LEASE_MS))
    })

    afterAll(async () => sut.deleteOutgoingMessages([notParked.id]))

    it('should return only the ids of those that were parked', () => {
      expect(removed).toEqual([message.id])
      expect(listed).toEqual([])
    })

    it('should keep the rest', () => {
      expect(idsOf(claimed)).toEqual([notParked.id])
    })
  })

  describe('and messages are claimed, refused and replayed by several processes at once', () => {
    const limit = 3
    const messages = Array.from({ length: 20 }, () =>
      createOutgoingMessage(new Date(Date.now() - 60_000))
    )
    const ids = idsOf(messages)
    let parkedCount = 0
    let replayedCount = 0
    let listed: ParkedOutgoingMessage[]

    beforeAll(async () => {
      await store(...messages)
      const claimAndRefuse = async () => {
        const claimed = await sut.claimDueOutgoingMessages({
          replies: false,
          limit: 5,
          leaseMs: 1,
          maxLeaseMs: 1
        })
        const parked = await sut.recordRefusedOutgoingMessages(
          claimed.map(({ id, attempts }) => ({
            id,
            attempts: attempts!,
            error: REFUSED
          })),
          limit
        )
        parkedCount += parked.length
      }
      const worker = async (rounds: number) => {
        for (let round = 0; round < rounds; round++) {
          await claimAndRefuse()
        }
      }
      const operator = async (inOrder: string[]) => {
        for (let round = 0; round < 10; round++) {
          const replayed = await sut.replayParkedOutgoingMessages(inOrder)
          replayedCount += replayed.length
        }
      }
      await Promise.all([
        worker(20),
        worker(20),
        worker(20),
        operator(ids),
        operator([...ids].reverse())
      ])
      // Until they're all parked, once nothing replays them any more
      while (parkedCount - replayedCount < messages.length) {
        await claimAndRefuse()
      }
      listed = await list()
    }, 30_000)

    afterAll(async () => sut.deleteOutgoingMessages(ids))

    it('should keep each message, parked after as many refusals as the limit', () => {
      expect(idsOf(listed).sort()).toEqual([...ids].sort())
      expect(new Set(listed.map(({ refusals }) => refusals))).toEqual(
        new Set([limit])
      )
    })
  })
}
