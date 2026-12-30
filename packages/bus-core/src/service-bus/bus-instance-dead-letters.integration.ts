import { defineCommand } from '@node-ts/bus-messages'
import { Mock } from 'typemoq'
import {
  DeadLettersIncomplete,
  DeadLettersNotSupported,
  DeadLettersOptionsInvalid
} from '../dead-letters'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { deadLetter } from '../recoverability'
import {
  DeadLetterQueue,
  RecordingInMemoryQueue,
  RecordingLogger
} from '../test'
import {
  EndpointNotFound,
  InMemoryQueue,
  Transport,
  TransportDeadLetter
} from '../transport'
import { Bus } from './bus'
import { BusInstance } from './bus-instance'
import { InvalidOperation } from './error'

const SECRET = 'a-secret-value'

const DeadLetterCommand = defineCommand(
  '@node-ts/bus-core/dead-letter-command'
)<{ value: string }>()

/**
 * A `bus-failure` header, as a transport writes it
 */
const failureOf = (
  endpoint: unknown,
  failure: Record<string, unknown> = {}
): string =>
  JSON.stringify({
    version: 1,
    endpoint,
    failedAt: '2026-01-02T00:00:00.000Z',
    failedAttempts: 3,
    error: { name: 'TypeError', message: 'Refused', stack: SECRET },
    ...failure
  })

describe('BusInstance dead letters', () => {
  const buses: BusInstance[] = []

  const build = (
    transport: Transport<any>,
    logger: (target: string) => Logger = () => Mock.ofType<Logger>().object
  ) => {
    const bus = Bus.configure()
      .withLogger(logger)
      .withTransport(transport)
      .withHandler(handlerFor(DeadLetterCommand, () => undefined))
      .build()
    buses.push(bus)
    return bus
  }

  const listing = async (
    ...stored: Partial<TransportDeadLetter>[]
  ): Promise<BusInstance> => build(new DeadLetterQueue('billing', stored))

  afterAll(async () => {
    await Promise.all(buses.map(async bus => bus.dispose()))
  })

  describe('when it is decided whose a dead letter is', () => {
    it.each<[string, Partial<TransportDeadLetter>, string | undefined]>([
      ['its failure names', { failureHeader: failureOf('billing') }, 'billing'],
      [
        'its failure names, if another service',
        { failureHeader: failureOf('shipping') },
        'shipping'
      ],
      ['the broker recorded', { movedFrom: 'billing' }, 'billing'],
      [
        'the broker recorded, whatever the failure says',
        { movedFrom: 'billing', failureHeader: failureOf('shipping') },
        'billing'
      ],
      [
        'the broker recorded, whatever a sender claims',
        { movedFrom: 'shipping', failureHeader: failureOf('billing') },
        'shipping'
      ]
    ])('should be the service that %s', async (_, stored, owner) => {
      const { deadLetters, others: left } = await (
        await listing(stored)
      ).listDeadLetters()
      expect(deadLetters).toHaveLength(owner === 'billing' ? 1 : 0)
      expect(left).toEqual(
        owner === 'billing' ? [] : [{ endpoint: owner, count: 1 }]
      )
    })

    it.each<[string, Partial<TransportDeadLetter>]>([
      ['nothing says', {}],
      ['its failure has no text as endpoint', { failureHeader: failureOf(1) }],
      ['its failure cannot be read', { failureHeader: '{' }]
    ])('should be unknown when %s', async (_, stored) => {
      const transport = new DeadLetterQueue('billing', [stored])
      const sut = build(transport)
      const list = await sut.listDeadLetters()
      expect(list.deadLetters).toEqual([])
      expect(list.others).toEqual([{ count: 1 }])
      const unchanged = { changed: [], notFound: ['id-0'], incomplete: false }
      const ids = ['id-0']
      expect(await sut.replayDeadLetters({ ids })).toEqual(unchanged)
      expect(await sut.removeDeadLetters({ ids })).toEqual(unchanged)
      expect([...transport.replayed, ...transport.removed]).toEqual([])
    })

    it('should count those of each service, the most first', async () => {
      const sut = await listing(
        { failureHeader: failureOf('shipping') },
        {},
        ...[1, 2, 3].map(() => ({ failureHeader: failureOf('stock') })),
        {}
      )
      expect((await sut.listDeadLetters()).others).toEqual([
        { endpoint: 'stock', count: 3 },
        { count: 2 },
        { endpoint: 'shipping', count: 1 }
      ])
    })
  })

  describe('when a dead letter is listed', () => {
    it('should only have what may be shown', async () => {
      const sut = await listing({
        failureHeader: failureOf('billing'),
        messageId: 'm',
        body: JSON.stringify(DeadLetterCommand({ value: SECRET }))
      })
      const { deadLetters } = await sut.listDeadLetters()
      expect(deadLetters).toEqual([
        {
          id: 'id-0',
          messageId: 'm',
          messageName: DeadLetterCommand.NAME,
          failedAt: new Date('2026-01-02T00:00:00.000Z'),
          failedAttempts: 3,
          error: { name: 'TypeError', message: 'Refused' }
        }
      ])
    })

    it('should leave out what a sender wrote that is not what it should be, and shorten the rest', async () => {
      const long = 'x'.repeat(5_000)
      const sut = await listing(
        {
          failureHeader: failureOf('billing', {
            failedAt: 'never',
            failedAttempts: -1,
            error: { name: { a: 1 }, message: long }
          }),
          messageId: { a: 1 } as never,
          body: 'not JSON'
        },
        {
          failureHeader: failureOf('billing', { failedAt: 1, error: null }),
          messageId: long,
          body: JSON.stringify({ $name: 1 })
        }
      )
      const { deadLetters } = await sut.listDeadLetters()
      const [first, second] = deadLetters
      expect(first).toEqual({
        id: 'id-0',
        messageId: undefined,
        messageName: undefined,
        failedAt: undefined,
        failedAttempts: undefined,
        error: { name: 'Error', message: expect.stringMatching(/^x{999}…$/) }
      })
      // It's needed to find the dead letter
      expect(second.messageId).toEqual(long)
      expect(second.messageName).toBeUndefined()
    })
  })

  describe('when dead letters are chosen', () => {
    const dayOf = (day: number) => `2026-01-0${day}T00:00:00.000Z`
    const stored = [1, 2, 3, 4].map(day => ({
      failureHeader: failureOf('billing', { failedAt: dayOf(day) }),
      messageId: `m-${day}`,
      body: JSON.stringify({ $name: day % 2 ? 'odd' : 'even' })
    }))
    const idsOf = async (
      sut: BusInstance,
      options: Parameters<BusInstance['listDeadLetters']>[0]
    ) => (await sut.listDeadLetters(options)).deadLetters.map(({ id }) => id)

    it('should match every filter', async () => {
      const sut = await listing(...stored, {
        failureHeader: failureOf('billing', { failedAt: undefined })
      })
      expect(await idsOf(sut, { messageName: 'odd' })).toEqual(['id-0', 'id-2'])
      expect(
        await idsOf(sut, {
          failedAfter: new Date(dayOf(2)),
          failedBefore: new Date(dayOf(4))
        })
      ).toEqual(['id-1', 'id-2'])
      expect(
        await idsOf(sut, {
          messageName: 'even',
          failedAfter: new Date(dayOf(3))
        })
      ).toEqual(['id-3'])
      expect(
        await idsOf(sut, { messageName: 'even', ids: ['id-0', 'id-1'] })
      ).toEqual(['id-1'])
    })

    it('should say whether there are more than the limit', async () => {
      const sut = await listing(...stored)
      expect(await sut.listDeadLetters({ limit: 4 })).toMatchObject({
        more: false
      })
      const limited = await sut.listDeadLetters({ limit: 3 })
      expect(limited.deadLetters).toHaveLength(3)
      expect(limited.more).toEqual(true)
    })

    it('should prefer an id to the messageId that a sender chose', async () => {
      const sut = await listing(
        { failureHeader: failureOf('billing'), messageId: 'id-1' },
        { failureHeader: failureOf('billing'), messageId: 'shared' },
        { failureHeader: failureOf('billing'), messageId: 'shared' }
      )
      expect(await idsOf(sut, { ids: ['id-1'] })).toEqual(['id-1'])
      expect(await idsOf(sut, { ids: ['shared'] })).toEqual(['id-1', 'id-2'])
      expect(await sut.replayDeadLetters({ ids: ['shared'] })).toMatchObject({
        changed: [],
        notFound: ['shared']
      })
    })

    it('should pass on that not all of them can be seen, unless it found what it looked for', async () => {
      const transport = new DeadLetterQueue('billing', stored)
      transport.isIncomplete = true
      const sut = build(transport)
      const isIncomplete = async (
        options?: Parameters<BusInstance['listDeadLetters']>[0]
      ) => (await sut.listDeadLetters(options)).incomplete
      expect(await isIncomplete()).toEqual(true)
      expect(await isIncomplete({ limit: 1 })).toEqual(true)
      expect(await isIncomplete({ ids: ['id-0', 'id-9'] })).toEqual(true)
      // Another dead letter can have the same messageId
      expect(await isIncomplete({ ids: ['m-1'] })).toEqual(true)
      expect(await isIncomplete({ ids: ['id-0', 'id-1'] })).toEqual(false)
    })

    it('should read the name of a message that the serializer refuses', async () => {
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new DeadLetterQueue('billing', [
            {
              failureHeader: failureOf('billing'),
              body: JSON.stringify({ $name: DeadLetterCommand.NAME })
            }
          ])
        )
        .withSerializer({
          serialize: JSON.stringify,
          deserialize: () => {
            throw new Error('Refused')
          },
          toPlain: message => message,
          toClass: message => message as never
        })
        .withHandler(handlerFor(DeadLetterCommand, () => undefined))
        .build()
      buses.push(sut)
      expect(await idsOf(sut, { messageName: DeadLetterCommand.NAME })).toEqual(
        ['id-0']
      )
    })

    it('should put back what it took and reject when the signal is aborted', async () => {
      const transport = new DeadLetterQueue('billing', stored)
      const stopping = new AbortController()
      const { read } = transport.deadLetters
      transport.deadLetters.read = async function* (options) {
        for await (const deadLetter of read(options)) {
          yield deadLetter
          stopping.abort()
        }
      }
      const error = await build(transport)
        .listDeadLetters({ signal: stopping.signal })
        .catch((thrown: unknown) => thrown)
      expect(error).toBe(stopping.signal.reason)
      expect(transport.releases).toEqual(1)
    })

    it.each([
      { limit: 0 },
      { limit: 1.5 },
      { failedAfter: new Date('never') },
      { failedBefore: '2026-01-01' as never }
    ])('should reject %p', async options => {
      await expect((await listing()).listDeadLetters(options)).rejects.toThrow(
        DeadLettersOptionsInvalid
      )
    })
  })

  describe('when dead letters are replayed', () => {
    const three = () =>
      new DeadLetterQueue(
        'billing',
        [1, 2, 3].map(() => ({ failureHeader: failureOf('billing') }))
      )
    const ids = ['id-0', 'id-1', 'id-2']

    it('should put back what it did not change', async () => {
      const transport = three()
      await build(transport).replayDeadLetters({ ids: ['id-0'] })
      expect(transport.releases).toEqual(1)
    })

    it('should finish the one in hand when the signal is aborted', async () => {
      const transport = three()
      const stopping = new AbortController()
      transport.onChange = () => stopping.abort()
      expect(
        await build(transport).replayDeadLetters({
          ids,
          signal: stopping.signal
        })
      ).toEqual({ changed: ['id-0'], notFound: [], incomplete: false })
      expect(transport.replayed).toEqual(['id-0'])
      expect(transport.releases).toEqual(1)
    })

    it('should say which it did not find, and whether that is because it could not see all', async () => {
      const transport = three()
      transport.isIncomplete = true
      const sut = build(transport)
      expect(await sut.replayDeadLetters({ ids: ['id-0', 'id-9'] })).toEqual({
        changed: ['id-0'],
        notFound: ['id-9'],
        incomplete: true
      })
      expect(await sut.removeDeadLetters({ ids: ['id-1'] })).toEqual({
        changed: ['id-1'],
        notFound: [],
        incomplete: false
      })
    })

    it('should not say it found one that is gone when it is changed', async () => {
      const transport = three()
      transport.deadLetters.replay = async ({ id }) => id !== 'id-1'
      expect(await build(transport).replayDeadLetters({ ids })).toEqual({
        changed: ['id-0', 'id-2'],
        notFound: ['id-1'],
        incomplete: false
      })
    })

    it('should fail, and say what it changed, when the transport cannot put back the others', async () => {
      const transport = three()
      const cause = new Error('Not back')
      const { read } = transport.deadLetters
      transport.deadLetters.read = async function* (options) {
        try {
          yield* read(options)
        } finally {
          await Promise.reject(cause)
        }
      }
      await expect(
        build(transport).replayDeadLetters({ ids: ['id-0'] })
      ).rejects.toMatchObject({
        constructor: DeadLettersIncomplete,
        changed: ['id-0'],
        inDoubt: undefined,
        cause
      })
    })

    it('should tell of each one before it is changed', async () => {
      const transport = three()
      const events: string[] = []
      transport.onChange = id => {
        events.push(`changes ${id}`)
      }
      await build(transport).replayDeadLetters({
        ids: ['id-2', 'id-0'],
        onChanging: id => events.push(`told of ${id}`)
      })
      expect(events).toEqual([
        'told of id-0',
        'changes id-0',
        'told of id-2',
        'changes id-2'
      ])
    })

    it('should say which are done and which is in doubt when it fails part way', async () => {
      const transport = three()
      const cause = new Error('Connection lost')
      transport.onChange = id => {
        if (id === 'id-1') {
          throw cause
        }
      }
      const error = await build(transport)
        .replayDeadLetters({ ids })
        .catch((thrown: unknown) => thrown)
      expect(error).toBeInstanceOf(DeadLettersIncomplete)
      expect(error).toMatchObject({
        action: 'replay',
        changed: ['id-0'],
        inDoubt: 'id-1',
        cause
      })
      expect(transport.replayed).toEqual(['id-0'])
      expect(transport.releases).toEqual(1)
    })

    it('should say which is in doubt when the first fails', async () => {
      const transport = three()
      transport.onChange = () => {
        throw new Error('Connection lost')
      }
      await expect(
        build(transport).removeDeadLetters({ ids })
      ).rejects.toMatchObject({ changed: [], inDoubt: 'id-0' })
    })

    it('should have none in doubt when the transport says it changed nothing', async () => {
      const transport = three()
      const refusal = Object.assign(new Error('Refused'), {
        isDeadLetterUnchanged: true
      })
      transport.onChange = id => {
        if (id === 'id-1') {
          throw refusal
        }
      }
      const sut = build(transport)
      await expect(sut.replayDeadLetters({ ids })).rejects.toMatchObject({
        changed: ['id-0'],
        inDoubt: undefined
      })
      await expect(sut.replayDeadLetters({ ids: ['id-1'] })).rejects.toBe(
        refusal
      )
    })

    it('should name the queue that is gone', async () => {
      const transport = three()
      transport.onChange = () => {
        throw new EndpointNotFound('DeadLetterQueue')
      }
      const replaying = build(transport).replayDeadLetters({ ids })
      await expect(replaying).rejects.toThrow(EndpointNotFound)
      await expect(replaying).rejects.toThrow('billing')
    })

    it('should reject more than 1,000 ids', async () => {
      const transport = three()
      await expect(
        build(transport).replayDeadLetters({
          ids: Array.from({ length: 1_001 }, (_, i) => String(i))
        })
      ).rejects.toThrow(DeadLettersOptionsInvalid)
      expect(transport.releases).toEqual(0)
    })
  })

  describe('when the transport cannot read its dead letters', () => {
    it('should say so without connecting', async () => {
      const transport = new DeadLetterQueue('billing')
      let isConnected = false
      const old = Object.assign(transport, {
        deadLetters: undefined,
        connect: async () => {
          isConnected = true
        }
      })
      await expect(
        build(old as unknown as Transport).listDeadLetters()
      ).rejects.toThrow(DeadLettersNotSupported)
      expect(isConnected).toEqual(false)
    })
  })

  describe('when the bus receives nothing', () => {
    it('should reject', async () => {
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(new InMemoryQueue())
        .asSendOnly()
        .build()
      await expect(sut.listDeadLetters()).rejects.toThrow(InvalidOperation)
      await sut.dispose()
      await expect(sut.listDeadLetters()).rejects.toThrow(InvalidOperation)
    })
  })

  describe('when a message fails on an InMemoryQueue', () => {
    const logger = new RecordingLogger()
    let isFixed = false
    let handled = 0
    let queue: RecordingInMemoryQueue
    let sut: BusInstance

    beforeAll(async () => {
      queue = new RecordingInMemoryQueue(() => undefined)
      sut = Bus.configure()
        .withLogger(logger.factory)
        .withTransport(queue)
        .withHandler(
          handlerFor(DeadLetterCommand, () => {
            handled++
            if (!isFixed) {
              throw new Error('Refused')
            }
          })
        )
        .withRecoverability(() => deadLetter())
        .build()
      await sut.initialize()
      await sut.start()
      await sut.send(DeadLetterCommand({ value: SECRET }), {
        messageId: 'm',
        attributes: { SECRET }
      })
      await queue.idle()
    })

    afterAll(async () => sut.dispose())

    it('should list it, replay it, and log its id but nothing it holds', async () => {
      const {
        deadLetters: [{ id, messageName }]
      } = await sut.listDeadLetters()
      expect(messageName).toEqual(DeadLetterCommand.NAME)
      isFixed = true
      logger.logs.length = 0
      expect(await sut.replayDeadLetters({ ids: [id] })).toMatchObject({
        changed: [id]
      })
      await queue.idle()

      expect(handled).toEqual(2)
      expect((await sut.listDeadLetters()).deadLetters).toEqual([])
      expect(await sut.replayDeadLetters({ ids: [id] })).toMatchObject({
        changed: [],
        notFound: [id]
      })
      expect(logger.holding(id)).not.toEqual([])
      expect(logger.holding(SECRET)).toEqual([])
    })
  })
})
