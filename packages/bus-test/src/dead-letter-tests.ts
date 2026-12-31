import {
  Bus,
  BusInstance,
  DeadLetter,
  deadLetter,
  EndpointNotFound,
  handlerFor,
  retry,
  Transport,
  TransportMessage
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, on } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { silentLogger } from './crashing-service'
import { DeadLetterTestEvent } from './interrupted-replay'
import { runUntilKilled } from './run-until-killed'

const HEADER = 'x-dead-letter-test'
const ATTEMPTS = 2
const VALUES = ['first', 'second', 'third']
const ERROR = new TypeError('The card was refused')

/**
 * How many dead letters two operators replay at once, or a process that's killed
 */
const MANY = 30

/**
 * How long each process that's killed gets for the dead letter in hand, so that they're killed at different points
 */
const KILL_AFTER_MS = [0, 1, 2, 4]

/**
 * What differs between the transports that run `deadLetterTests`
 */
export interface DeadLetterTestOptions {
  /**
   * Whether services share a dead letter queue, so that each has to leave those of others alone
   */
  isShared: boolean

  /**
   * Deletes the queue of a service, but not the one with its dead letters
   */
  deleteQueue: (queueName: string) => Promise<void>

  /**
   * Gets the native headers of a message, which has the `bus-failure` too if there is one
   */
  readHeaders: (message: TransportMessage<any>) => Record<string, unknown>

  /**
   * Whether the transport always calls `onIncomplete`, as its broker never says for certain that a queue is empty. The suite
   * then expects `incomplete` to be true each time.
   * @default false
   */
  isAlwaysIncomplete?: boolean | undefined

  /**
   * A script that calls `runInterruptedReplay` with a transport that reads the queue in the `QUEUE_NAME` environment
   * variable, and the other environment variables it needs. Leave it out if the broker hides what a killed process held
   * for longer than a test can wait, or if every read is incomplete, since the suite waits for one that isn't.
   */
  interruptedReplay?: { script: string; env: NodeJS.ProcessEnv }
}

interface Handled {
  value: string
  attributes: MessageAttributes
  headers: Record<string, unknown>
}

/**
 * A service that fails every message until it's fixed
 */
class TestService {
  isFixed = false
  readonly handled: Handled[] = []
  private readonly events = new EventEmitter()
  private failed = 0
  private readonly bus: BusInstance

  constructor(
    readonly queueName: string,
    transport: Transport,
    readHeaders: DeadLetterTestOptions['readHeaders'],
    attempts = ATTEMPTS
  ) {
    const fail = transport.fail.bind(transport)
    transport.fail = async (...args) => {
      await fail(...args)
      this.failed++
      this.events.emit('change')
    }
    this.bus = Bus.configure()
      .withLogger(() => silentLogger)
      .withTransport(transport)
      .withMiddleware({
        incoming: async ({ message, attributes, transportMessage }, next) => {
          this.handled.push({
            value: (message as ReturnType<typeof DeadLetterTestEvent>).value,
            attributes,
            headers: readHeaders(transportMessage)
          })
          this.events.emit('change')
          await next()
        },
        outgoing: async (context, next) => {
          context.headers[HEADER] = 'kept'
          await next()
        }
      })
      .withHandler(
        handlerFor(DeadLetterTestEvent, () => {
          if (!this.isFixed) {
            throw ERROR
          }
        })
      )
      .withRecoverability(({ failedAttempts }) =>
        failedAttempts < attempts ? retry(0) : deadLetter()
      )
      .withAutoProvision()
      .build()
  }

  async start(): Promise<void> {
    await this.bus.initialize()
    await this.bus.start()
  }

  async publish(
    value: string,
    attributes?: Partial<MessageAttributes>
  ): Promise<void> {
    await this.bus.publish(DeadLetterTestEvent({ value }), attributes)
  }

  /**
   * Gets the `messageId` of each of the service's dead letters
   */
  async listDeadLetters(): Promise<(string | undefined)[]> {
    const { deadLetters } = await this.bus.listDeadLetters({ limit: 1_000 })
    return deadLetters.map(({ messageId }) => messageId)
  }

  countOf(value: string): number {
    return this.handled.filter(message => message.value === value).length
  }

  async untilFailed(count: number): Promise<void> {
    await this.until(() => this.failed >= count)
  }

  async until(isDone: () => boolean): Promise<void> {
    const changes = on(this.events, 'change')
    while (!isDone()) {
      await changes.next()
    }
    await changes.return!()
  }

  async dispose(): Promise<void> {
    await this.bus.dispose()
  }
}

/**
 * A suite of tests of `bus.listDeadLetters()`, `bus.replayDeadLetters()` and `bus.removeDeadLetters()`, for a transport
 * that has `deadLetters`. The services and the operators
 * that act on their dead letters have a bus and a transport each, as they do when an operator runs `bus failed`.
 * @param createTransport Creates a transport that reads the queue it's given. If services share a dead letter queue, so
 * should these, with nothing else that uses it.
 * @param options what differs between transports
 */
export const deadLetterTests = (
  createTransport: (queueName: string) => Transport,
  {
    isShared,
    deleteQueue,
    readHeaders,
    isAlwaysIncomplete = false,
    interruptedReplay
  }: DeadLetterTestOptions
): void => {
  jest.setTimeout(90_000)

  describe('when two services have dead letters', () => {
    const run = randomUUID()
    const billing = `bus-test-billing-${run}`
    const shipping = `bus-test-shipping-${run}`
    const operators: BusInstance[] = []
    let service: TestService
    let otherService: TestService

    /**
     * Makes a bus that's never initialized or started
     */
    const operatorOf = (queueName: string): BusInstance => {
      const operator = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport(queueName))
        .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
        .build()
      operators.push(operator)
      return operator
    }

    const listAll = async (operator: BusInstance): Promise<DeadLetter[]> =>
      (await operator.listDeadLetters({ limit: 1_000 })).deadLetters

    const othersOf = (queueName: string, count: number) =>
      isShared ? [{ endpoint: queueName, count }] : []

    let sut: BusInstance
    let other: BusInstance
    const messageIds = VALUES.map(value => `${value}-${run}`)

    beforeAll(async () => {
      const start = async (queueName: string) => {
        const started = new TestService(
          queueName,
          createTransport(queueName),
          readHeaders
        )
        await started.start()
        return started
      }
      service = await start(billing)
      otherService = await start(shipping)
      sut = operatorOf(billing)
      other = operatorOf(shipping)
      for (const [index, value] of VALUES.entries()) {
        await service.publish(value, {
          messageId: messageIds[index],
          correlationId: 'a-correlation',
          attributes: { tenant: 'a' },
          stickyAttributes: { workflowId: 'b' }
        })
        // One after the other, so that the time each failed tells them apart
        await service.untilFailed(index + 1)
        await otherService.untilFailed(index + 1)
      }
    })

    afterAll(async () => {
      await Promise.all([
        ...operators.map(async operator => operator.dispose()),
        service.dispose(),
        otherService.dispose()
      ])
    })

    it('should list those of the service, and only count those of the other', async () => {
      const { deadLetters, more, incomplete, others } =
        await sut.listDeadLetters()
      expect(deadLetters.map(({ messageId }) => messageId).sort()).toEqual(
        [...messageIds].sort()
      )
      for (const found of deadLetters) {
        expect(found).toEqual({
          id: expect.any(String),
          messageId: expect.any(String),
          messageName: DeadLetterTestEvent.NAME,
          failedAt: expect.any(Date),
          failedAttempts: ATTEMPTS,
          error: { name: 'TypeError', message: ERROR.message }
        })
      }
      expect({ more, incomplete, others }).toEqual({
        more: false,
        incomplete: isAlwaysIncomplete,
        others: othersOf(shipping, VALUES.length)
      })
    })

    it('should find the same ids however often it looks, also when it stops early', async () => {
      const idsOf = async () => (await listAll(sut)).map(({ id }) => id).sort()
      const ids = await idsOf()
      for (let i = 0; i < 5; i++) {
        const { deadLetters, more } = await sut.listDeadLetters({ limit: 1 })
        expect(deadLetters).toHaveLength(1)
        expect(more).toEqual(true)
      }
      expect(await idsOf()).toEqual(ids)
    })

    it('should find them by id, messageId, name and time', async () => {
      const all = await listAll(sut)
      const [first, second, third] = messageIds.map(id =>
        all.find(({ messageId }) => messageId === id)!
      )
      const find = async (
        options: Parameters<BusInstance['listDeadLetters']>[0]
      ) =>
        (await sut.listDeadLetters(options)).deadLetters
          .map(({ id }) => id)
          .sort()
      const idsOf = (...found: DeadLetter[]) => found.map(({ id }) => id).sort()

      expect(await find({ ids: [first.id, third.messageId!] })).toEqual(
        idsOf(first, third)
      )
      expect(await find({ messageName: DeadLetterTestEvent.NAME })).toEqual(
        idsOf(first, second, third)
      )
      expect(await find({ messageName: 'another' })).toEqual([])
      expect(await find({ failedAfter: second.failedAt })).toEqual(
        idsOf(second, third)
      )
      expect(await find({ failedBefore: second.failedAt })).toEqual(
        idsOf(first)
      )
    })

    it("should not change another service's", async () => {
      const own = (await listAll(sut)).map(({ id }) => id)
      const ids = (await listAll(other))
        .map(({ id }) => id)
        // Redis can give two services' dead letters the same id, when they fail in the same millisecond
        .filter(id => !own.includes(id))
      const unchanged = {
        changed: [],
        notFound: ids,
        incomplete: isAlwaysIncomplete
      }
      expect(await sut.replayDeadLetters({ ids })).toEqual(unchanged)
      expect(await sut.removeDeadLetters({ ids })).toEqual(unchanged)
      expect(await listAll(other)).toHaveLength(VALUES.length)
    })

    it('should give one that is replayed all its attempts', async () => {
      const [{ id, messageId }] = await listAll(sut)
      const handledBefore = service.handled.length
      expect(await sut.replayDeadLetters({ ids: [id] })).toEqual({
        changed: [id],
        notFound: [],
        // It looks no further once it has found every id
        incomplete: expect.any(Boolean)
      })
      await service.untilFailed(VALUES.length + 1)

      expect(service.handled.length - handledBefore).toEqual(ATTEMPTS)
      const [again] = (await sut.listDeadLetters({ ids: [messageId!] }))
        .deadLetters
      expect(again.id).not.toEqual(id)
      expect(again.failedAttempts).toEqual(ATTEMPTS)
      expect(await sut.replayDeadLetters({ ids: [id] })).toMatchObject({
        changed: [],
        notFound: [id]
      })
    })

    it('should replay one as it was sent, to its service alone', async () => {
      service.isFixed = true
      const handledBefore = service.handled.length
      const { deadLetters } = await sut.listDeadLetters({
        ids: [messageIds[1]]
      })
      const changed: string[] = []
      const [{ id }] = deadLetters
      await sut.replayDeadLetters({
        ids: [id],
        onChanging: changingId => changed.push(changingId)
      })
      await service.until(() => service.handled.length > handledBefore)

      expect(changed).toEqual([id])
      const replayed = service.handled.at(-1)!
      expect(replayed.value).toEqual(VALUES[1])
      expect(replayed.attributes).toMatchObject({
        messageId: messageIds[1],
        correlationId: 'a-correlation',
        attributes: { tenant: 'a' },
        stickyAttributes: { workflowId: 'b' }
      })
      expect(replayed.headers).toMatchObject({ [HEADER]: 'kept' })
      expect(replayed.headers).not.toHaveProperty('bus-failure')
      expect(await listAll(sut)).toHaveLength(VALUES.length - 1)
      expect(await listAll(other)).toHaveLength(VALUES.length)
      expect(otherService.handled).toHaveLength(VALUES.length * ATTEMPTS)
    })

    it('should remove one without its service getting it', async () => {
      const handledBefore = service.handled.length
      const [{ id }] = await listAll(sut)
      expect(await sut.removeDeadLetters({ ids: [id] })).toMatchObject({
        changed: [id]
      })
      expect(await sut.removeDeadLetters({ ids: [id] })).toMatchObject({
        changed: [],
        notFound: [id]
      })
      expect((await listAll(sut)).map(found => found.id)).not.toContain(id)
      expect(service.handled).toHaveLength(handledBefore)
    })

    describe('and there are many', () => {
      const failMany = async (prefix: string) => {
        const values = Array.from({ length: MANY }, (_, i) => `${prefix}-${i}`)
        const failedBefore = (await listAll(sut)).length
        service.isFixed = false
        for (const value of values) {
          await service.publish(value)
        }
        await service.until(() =>
          values.every(value => service.countOf(value) >= ATTEMPTS)
        )
        // The last ones are still on their way to the dead letter queue when they're handled
        while ((await listAll(sut)).length < failedBefore + MANY);
        service.isFixed = true
        return values
      }

      it('should not repeat any when two operators replay them at once', async () => {
        const values = await failMany('two')
        const second = operatorOf(billing)
        const ids = (await listAll(sut)).map(({ id }) => id)
        const changed = (
          await Promise.all(
            [sut, second].map(async operator => {
              const result = await operator.replayDeadLetters({ ids })
              if (!result.incomplete) {
                // So they're gone, not held by the other
                const left = (await listAll(operator)).map(({ id }) => id)
                expect(left.filter(id => result.notFound.includes(id))).toEqual(
                  []
                )
              }
              return result.changed
            })
          )
        ).flat()
        expect(new Set(changed).size).toEqual(changed.length)

        // Each may have missed what the other held
        changed.push(...(await sut.replayDeadLetters({ ids })).changed)
        expect([...changed].sort()).toEqual([...ids].sort())
        await service.until(() =>
          values.every(value => service.countOf(value) > ATTEMPTS)
        )
        expect(values.map(value => service.countOf(value))).toEqual(
          values.map(() => ATTEMPTS + 1)
        )
        expect(await listAll(sut)).toEqual([])
      })

      if (interruptedReplay) {
        it('should repeat at most one for each process that is killed, and lose none', async () => {
          const values = await failMany('killed')
          const directory = await mkdtemp(join(tmpdir(), 'bus-test-replay-'))
          const exits: unknown[] = []
          const messageIdOf = new Map(
            (await listAll(sut)).map(({ id, messageId }) => [id, messageId])
          )
          const inDoubt: unknown[] = []
          try {
            for (const delay of KILL_AFTER_MS) {
              const report = join(directory, `replayed-${delay}`)
              exits.push(
                await runUntilKilled(interruptedReplay.script, {
                  ...interruptedReplay.env,
                  QUEUE_NAME: billing,
                  REPLAY_REPORT: report,
                  REPLAY_KILL_AFTER_MS: String(delay)
                })
              )
              // The broker may take a moment to put back what the process held
              let list = await sut.listDeadLetters({ limit: 1_000 })
              while (list.incomplete) {
                list = await sut.listDeadLetters({ limit: 1_000 })
              }
              const left = list.deadLetters.map(({ id }) => id)
              const told = (await readFile(report, 'utf8')).trim().split('\n')
              // Only the last one that the process told of can still be there
              const last = told.pop()!
              expect(left.filter(id => told.includes(id))).toEqual([])
              inDoubt.push(messageIdOf.get(last))
            }
          } finally {
            await rm(directory, { recursive: true })
          }
          expect(exits).toEqual(KILL_AFTER_MS.map(() => 'SIGKILL'))

          const ids = (await listAll(sut)).map(({ id }) => id)
          const { changed } = await sut.replayDeadLetters({ ids })
          expect(changed).toHaveLength(ids.length)
          await service.until(() =>
            values.every(value => service.countOf(value) > ATTEMPTS)
          )
          // Sent last, so what was repeated has arrived once this has
          await service.publish('after')
          await service.until(() => service.countOf('after') > 0)
          const repeated = values.filter(
            value => service.countOf(value) > ATTEMPTS + 1
          )
          expect(repeated.length).toBeLessThanOrEqual(KILL_AFTER_MS.length)
          expect(inDoubt).toEqual(
            expect.arrayContaining(
              repeated.map(
                value =>
                  service.handled.find(message => message.value === value)!
                    .attributes.messageId
              )
            )
          )
        })
      }
    })

    it('should change nothing when the queue of the service is gone', async () => {
      await otherService.dispose()
      const ids = (await listAll(other)).map(({ id }) => id)
      await deleteQueue(shipping)
      const replaying = other.replayDeadLetters({ ids })
      await expect(replaying).rejects.toThrow(EndpointNotFound)
      await expect(replaying).rejects.toThrow(shipping)
      expect((await listAll(other)).map(({ id }) => id).sort()).toEqual(
        [...ids].sort()
      )
    })
  })

  describe('when three services dead-letter the same events the first time they get them', () => {
    const run = randomUUID()
    const queueNames = ['a', 'b', 'c'].map(name => `bus-test-${name}-${run}`)
    const messageIds = VALUES.map(value => `${value}-${run}`)
    let services: TestService[]
    const listed: (string | undefined)[][] = []

    beforeAll(async () => {
      services = queueNames.map(
        queueName =>
          new TestService(queueName, createTransport(queueName), readHeaders, 1)
      )
      for (const service of services) {
        await service.start()
      }
      for (const [index, value] of VALUES.entries()) {
        await services[0].publish(value, { messageId: messageIds[index] })
      }
      await Promise.all(
        services.map(async service => service.untilFailed(VALUES.length))
      )
      // One after the other, since listing holds the messages of a shared queue
      for (const service of services) {
        listed.push(await service.listDeadLetters())
      }
    })

    afterAll(async () => {
      await Promise.all(services.map(async service => service.dispose()))
    })

    it('should keep a dead letter of each event for each of them', () => {
      expect(listed.map(ids => ids.sort())).toEqual(
        queueNames.map(() => [...messageIds].sort())
      )
    })
  })
}
