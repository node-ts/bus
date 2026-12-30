import {
  Bus,
  BusInstance,
  createMessageFailure,
  DeadLettersIncomplete,
  FAILURE_HEADER,
  handlerFor,
  toFailureHeader
} from '@node-ts/bus-core'
import {
  DeadLetterTestEvent,
  deadLetterTests,
  silentLogger
} from '@node-ts/bus-test'
import {
  ChannelModel,
  ConfirmChannel,
  connect,
  ConsumeMessage,
  GetMessage,
  Options
} from 'amqplib'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  RabbitMqDeadLetterQueueUnsafe,
  RabbitMqDeadLettersInterrupted,
  RabbitMqManagementUrlMissing
} from './error'
import { RabbitMqLimits, withLimits } from './rabbitmq-limits'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqTransportConfiguration } from './rabbitmq-transport-configuration'
import {
  createVirtualHost,
  deleteVirtualHost,
  REPLIES,
  setDeliveryLimit,
  TcpProxy,
  untilDeliveryLimitIsKnown
} from './test'

jest.setTimeout(60_000)

const brokerUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@127.0.0.1'
const managementUrl =
  process.env.RABBITMQ_MANAGEMENT_URL || 'http://127.0.0.1:15672'

const SERVICE = 'billing'
/**
 * Shared by most tests, since the management API takes seconds to know a queue's limit
 */
const DEAD_LETTERS = 'dead-letter'

describe('RabbitMqTransport dead letters', () => {
  const virtualHost = `bus-rabbitmq-dead-letters-${randomUUID()}`
  const url = new URL(brokerUrl)
  url.pathname = `/${virtualHost}`
  const connectionString = url.toString()
  const buses: BusInstance[] = []
  let connection: ChannelModel
  let channel: ConfirmChannel
  /**
   * Whether a look that ends cleanly counts towards the delivery limit
   */
  let countsEveryLook: boolean

  beforeAll(async () => {
    await createVirtualHost(virtualHost, 'quorum')
    connection = await connect(connectionString)
    channel = await connection.createConfirmChannel()
    const [major, minor] = connection.connection.serverProperties.version
      .split('.')
      .map(Number)
    countsEveryLook = major < 4 || (major === 4 && minor < 3)
  })

  afterAll(async () => {
    await Promise.all(buses.map(async bus => bus.dispose()))
    await connection.close()
    await deleteVirtualHost(virtualHost)
  })

  const operatorOf = (
    deadLetterQueueName: string,
    configuration: Partial<RabbitMqTransportConfiguration> = {},
    limits: Partial<RabbitMqLimits> = {}
  ): BusInstance => {
    const bus = Bus.configure()
      .withLogger(() => silentLogger)
      .withTransport(
        new RabbitMqTransport(
          withLimits(
            {
              queueName: SERVICE,
              deadLetterQueueName,
              connectionString,
              managementUrl,
              ...configuration
            },
            limits
          )
        )
      )
      .withHandler(handlerFor(DeadLetterTestEvent, () => undefined))
      .build()
    buses.push(bus)
    return bus
  }

  /**
   * Declares a service queue and a dead letter queue of its own, with a number of dead letters
   */
  const addDeadLetters = async (
    queue: string,
    count: number,
    deliveryLimit?: number,
    queueType = 'quorum'
  ) => {
    await channel.assertQueue(SERVICE, {
      arguments: { 'x-queue-type': 'quorum' }
    })
    await channel.purgeQueue(SERVICE)
    await channel.assertQueue(queue, {
      arguments: {
        'x-queue-type': queueType,
        ...(deliveryLimit === undefined
          ? {}
          : { 'x-delivery-limit': deliveryLimit })
      }
    })
    await channel.purgeQueue(queue)
    if (queueType === 'quorum') {
      await untilDeliveryLimitIsKnown(virtualHost, queue)
    }
    for (let i = 0; i < count; i++) {
      addDeadLetter(queue, `${i}`)
    }
    await channel.waitForConfirms()
  }

  const addDeadLetter = (
    queue: string,
    value: string,
    options: Options.Publish = {}
  ) =>
    channel.sendToQueue(
      queue,
      Buffer.from(JSON.stringify(DeadLetterTestEvent({ value }))),
      {
        messageId: value,
        headers: {
          [FAILURE_HEADER]: toFailureHeader(
            createMessageFailure(new Error('Refused'), {
              endpoint: SERVICE,
              failedAttempts: 1,
              messageId: value
            })
          )
        },
        ...options
      }
    )

  const countOf = async (queue: string) =>
    (await channel.checkQueue(queue)).messageCount

  const until = async (queue: string, count: number) => {
    while ((await countOf(queue)) !== count);
  }

  const idsOf = async (sut: BusInstance): Promise<string[]> =>
    (await sut.listDeadLetters({ limit: 10_000 })).deadLetters.map(
      ({ id }) => id
    )

  /**
   * Takes everything in a queue, and closes the connection without settling it, as a process that's killed does
   */
  const cutOff = async (queue: string, count: number) => {
    const cut = await connect(connectionString)
    const cutChannel = await cut.createChannel()
    let taken = 0
    await new Promise<void>((resolve, reject) => {
      cutChannel
        .consume(queue, () => {
          if (++taken === count) {
            resolve()
          }
        })
        .catch(reject)
    })
    await cut.close()
    await until(queue, count)
  }

  describe.each(['quorum', 'classic'] as const)('on %s queues', queueType => {
    const deadLetterQueueName = `shared-${queueType}`
    const createTransport = (queueName: string) =>
      new RabbitMqTransport({
        queueName,
        deadLetterQueueName,
        queueType,
        connectionString,
        managementUrl
      })

    beforeAll(async () => {
      const bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(createTransport(`provisions-${queueType}`))
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.dispose()
      await untilDeliveryLimitIsKnown(virtualHost, deadLetterQueueName)
    })

    deadLetterTests(createTransport, {
      isShared: true,
      deleteQueue: async queueName => {
        await channel.deleteQueue(queueName)
      },
      readHeaders: ({ raw }) =>
        (raw as ConsumeMessage).properties.headers ?? {},
      interruptedReplay: {
        script: join(__dirname, 'test/interrupted-replay.mts'),
        env: {
          CONNECTION_STRING: connectionString,
          DEAD_LETTER_QUEUE_NAME: deadLetterQueueName,
          QUEUE_TYPE: queueType,
          MANAGEMENT_URL: managementUrl
        }
      }
    })
  })

  describe.each(['quorum', 'classic'] as const)(
    'when someone else uses a %s queue at the same time',
    queueType => {
      const queue = `watched-${queueType}`

      it('should always show that it is there while it holds any', async () => {
        const count = 3_000
        await addDeadLetters(queue, count, undefined, queueType)
        const watcher = await connection.createChannel()
        const states: { messageCount: number; consumerCount: number }[] = []
        let isDone = false
        const watching = (async () => {
          while (!isDone) {
            states.push(await watcher.checkQueue(queue))
          }
        })()
        const sut = operatorOf(queue)
        const ids = await idsOf(sut)
        for (let i = 0; i < 5; i++) {
          await sut.listDeadLetters({ limit: 1 })
        }
        await sut.removeDeadLetters({ ids: ids.slice(0, 1) })
        await until(queue, count - 1)
        isDone = true
        await watching
        await watcher.close()

        // Someone who sees neither the consumer nor all messages would think that it has them all
        expect(
          states.filter(
            ({ messageCount, consumerCount }) =>
              !consumerCount && messageCount < count - 1
          )
        ).toEqual([])
        expect(states.some(({ consumerCount }) => consumerCount > 0)).toEqual(
          true
        )
      })

      it('should not call those that they hold gone', async () => {
        await addDeadLetters(queue, 3, undefined, queueType)
        const sut = operatorOf(queue)
        const ids = await idsOf(sut)
        const holder = await connection.createChannel()
        await holder.prefetch(1)
        await new Promise<void>((resolve, reject) => {
          holder.consume(queue, () => resolve()).catch(reject)
        })
        const { changed, notFound, incomplete } = await sut.replayDeadLetters({
          ids
        })
        expect(changed).toHaveLength(2)
        expect(notFound).toEqual(ids.filter(id => !changed.includes(id)))
        expect(incomplete).toEqual(true)
        await holder.close()
        await until(queue, 1)
      })

      /**
       * Reads all dead letters, and does something after each
       * @returns how many it read, and how often it said that it couldn't see all
       */
      const readAll = async (onRead: (read: number) => Promise<void>) => {
        const transport = new RabbitMqTransport({
          queueName: SERVICE,
          deadLetterQueueName: queue,
          connectionString,
          managementUrl
        })
        const bus = Bus.configure()
          .withLogger(() => silentLogger)
          .withTransport(transport)
          .build()
        buses.push(bus)
        // Connects it
        await bus.listDeadLetters()
        let read = 0
        let incomplete = 0
        for await (const _ of transport.deadLetters.read({
          onIncomplete: () => incomplete++
        })) {
          await onRead(++read)
        }
        return { read, incomplete }
      }

      it('should end while more keep arriving', async () => {
        await addDeadLetters(queue, 20, undefined, queueType)
        const result = await readAll(async read => {
          addDeadLetter(queue, `new-${read}`)
          await channel.waitForConfirms()
        })
        // Those that came during the first 20 are read too, but not those that came during these
        expect(result).toEqual({ read: 40, incomplete: 0 })
        expect(await countOf(queue)).toEqual(60)
      })

      it('should say that it did not see all when someone takes one that came meanwhile', async () => {
        await addDeadLetters(queue, 3, undefined, queueType)
        const holder = await connection.createChannel()
        await holder.prefetch(1)
        const result = await readAll(async read => {
          if (read === 1) {
            const held = new Promise<void>((resolve, reject) => {
              holder.consume(queue, () => resolve()).catch(reject)
            })
            addDeadLetter(queue, 'held')
            await held
            addDeadLetter(queue, 'seen')
            await channel.waitForConfirms()
          }
        })
        await holder.close()
        await until(queue, 5)
        expect(result).toEqual({ read: 4, incomplete: 1 })
      })

      it('should say that it did not see all when someone put back one that came meanwhile', async () => {
        await addDeadLetters(queue, 3, undefined, queueType)
        const holder = await connection.createChannel()
        const result = await readAll(async read => {
          if (read === 1) {
            addDeadLetter(queue, 'returned')
            await channel.waitForConfirms()
            holder.nack((await holder.get(queue)) as GetMessage)
            await until(queue, 1)
          }
        })
        await holder.close()
        expect(result).toEqual({ read: 4, incomplete: 1 })
      })
    }
  )

  describe('when a sender sets headers that nobody expects', () => {
    it('should still list and replay the others', async () => {
      await addDeadLetters(DEAD_LETTERS, 1, 1_000_000)
      const odd = { toString: 'text', valueOf: 'text' }
      const headers = {
        [FAILURE_HEADER]: odd,
        'x-delivery-count': odd,
        'x-acquired-count': odd,
        'x-last-death-queue': odd,
        'x-last-death-reason': odd
      }
      addDeadLetter(DEAD_LETTERS, 'odd', { headers })
      await channel.waitForConfirms()
      const sut = operatorOf(DEAD_LETTERS, {
        managementUrl: countsEveryLook ? managementUrl : undefined
      })
      // Looking again shows them as redelivered
      let ids: string[] = []
      for (let i = 0; i < 4; i++) {
        const { deadLetters, others } = await sut.listDeadLetters()
        expect(others).toEqual([{ count: 1 }])
        ids = deadLetters.map(({ id }) => id)
        expect(ids).toHaveLength(1)
      }
      expect(await sut.replayDeadLetters({ ids })).toMatchObject({
        changed: ids
      })
    })

    it('should stop at a delivery count that is too high, and name the message', async () => {
      if (countsEveryLook) {
        // The queue replaces it with its own
        return
      }
      await addDeadLetters(DEAD_LETTERS, 1, 1_000_000)
      addDeadLetter(DEAD_LETTERS, 'forged', {
        headers: { 'x-delivery-count': 10_000 }
      })
      await channel.waitForConfirms()
      const sut = operatorOf(DEAD_LETTERS, { managementUrl: undefined })
      // It's only known to be the queue's once it's delivered again
      await sut.listDeadLetters()
      await expect(sut.listDeadLetters()).rejects.toMatchObject({
        constructor: RabbitMqDeadLetterQueueUnsafe,
        deliveryCount: 10_000,
        messageId: 'forged'
      })
      expect(await countOf(DEAD_LETTERS)).toEqual(2)
    })

    it('should not send a replay to other queues, or keep what would stop it', async () => {
      await addDeadLetters(DEAD_LETTERS, 0, 1_000_000)
      await channel.assertQueue('elsewhere')
      const { headers } = {
        headers: {
          [FAILURE_HEADER]: toFailureHeader(
            createMessageFailure(new Error('Refused'), {
              endpoint: SERVICE,
              failedAttempts: 1,
              messageId: 'copied'
            })
          ),
          abandonedDeliveries: 3,
          kept: 'yes'
        }
      }
      addDeadLetter(DEAD_LETTERS, 'copied', {
        headers,
        CC: 'elsewhere',
        expiration: 60_000
      })
      await channel.waitForConfirms()
      await channel.purgeQueue('elsewhere')
      const sut = operatorOf(DEAD_LETTERS)
      await sut.replayDeadLetters({ ids: await idsOf(sut) })
      await until(SERVICE, 1)
      const replayed = await channel.get(SERVICE, { noAck: true })
      expect(replayed && replayed.properties.headers).toEqual({ kept: 'yes' })
      expect(replayed && replayed.properties.expiration).toBeUndefined()
      expect(await countOf('elsewhere')).toEqual(0)
    })
  })

  describe('when RabbitMQ stops answering', () => {
    let proxy: TcpProxy
    let sut: BusInstance
    let ids: string[]

    beforeEach(async () => {
      await addDeadLetters(DEAD_LETTERS, 3, 1_000_000)
      proxy = new TcpProxy(connectionString)
      await proxy.listen()
      sut = operatorOf(
        DEAD_LETTERS,
        { connectionString: proxy.connectionString },
        { replayTimeoutMs: 500 }
      )
      ids = await idsOf(sut)
    })

    afterEach(async () => proxy.close())

    it('should fail when it cannot tell whether they are back', async () => {
      proxy.holdFrom = { reply: REPLIES.cancelAccepted, hold: 'replies' }
      await expect(sut.listDeadLetters()).rejects.toMatchObject({
        constructor: RabbitMqDeadLettersInterrupted,
        help: expect.stringContaining('list the dead letters again')
      })
    })

    it('should say what it replayed, also when it cannot tell whether the others are back', async () => {
      proxy.holdFrom = { reply: REPLIES.cancelAccepted, hold: 'replies' }
      await expect(
        sut.replayDeadLetters({ ids: ids.slice(0, 1) })
      ).rejects.toMatchObject({
        constructor: DeadLettersIncomplete,
        changed: ids.slice(0, 1),
        inDoubt: undefined,
        cause: { constructor: RabbitMqDeadLettersInterrupted }
      })
    })

    it('should not wait for ever for the answer after it removed one', async () => {
      await expect(
        sut.removeDeadLetters({
          ids,
          onChanging: () => {
            proxy.holdFrom = { reply: REPLIES.queueDeclared, hold: 'replies' }
          }
        })
      ).rejects.toMatchObject({
        constructor: DeadLettersIncomplete,
        changed: [],
        inDoubt: expect.any(String)
      })
    })
  })

  describe('when there are more than one block, and acks let RabbitMQ send more', () => {
    it('should reach all of them', async () => {
      await addDeadLetters(DEAD_LETTERS, 2_500, 1_000_000)
      const sut = operatorOf(DEAD_LETTERS)
      const ids = await idsOf(sut)
      expect(new Set(ids).size).toEqual(2_500)

      // Every other one, so that all blocks have some that are acked and some that stay
      const chosen = ids.filter((_, index) => index % 5 < 2)
      const { changed } = await sut.replayDeadLetters({ ids: chosen })
      expect(changed).toHaveLength(1_000)
      expect(await countOf(DEAD_LETTERS)).toEqual(1_500)
      await until(SERVICE, 1_000)
    })
  })

  describe('when RabbitMQ deletes messages after 20 deliveries', () => {
    it('should lose none, however often it looks', async () => {
      await addDeadLetters('limited', 10, 20)
      const sut = operatorOf('limited', { managementUrl: undefined })
      if (countsEveryLook) {
        await expect(sut.listDeadLetters()).rejects.toThrow(
          RabbitMqManagementUrlMissing
        )
      } else {
        for (let i = 0; i < 25; i++) {
          const list = await sut.listDeadLetters({ limit: 1 })
          expect(list.deadLetters).toHaveLength(1)
        }
      }
      expect(await countOf('limited')).toEqual(10)
    })

    it('should refuse to look once a dead letter was cut off too often', async () => {
      if (countsEveryLook) {
        return
      }
      await addDeadLetters('cut-off', 3, 20)
      const sut = operatorOf('cut-off', { managementUrl: undefined })
      for (let i = 0; i < 3; i++) {
        expect(await idsOf(sut)).toHaveLength(3)
        await cutOff('cut-off', 3)
      }
      for (let i = 0; i < 2; i++) {
        await expect(sut.listDeadLetters()).rejects.toMatchObject({
          deliveryCount: 3,
          messageId: expect.any(String),
          help: expect.stringContaining('managementUrl')
        })
      }
      // The limit is known through the management API, and leaves room for more
      expect(await idsOf(operatorOf('cut-off'))).toHaveLength(3)
      expect(await countOf('cut-off')).toEqual(3)
    })
  })

  describe('when a policy sets a lower limit than the queue', () => {
    it('should refuse to look, and say how to raise it', async () => {
      const limit = countsEveryLook ? 5 : 0
      // Before the queue, since the management API takes seconds to notice a change to one it knows
      await setDeliveryLimit(virtualHost, limit, '^policy$')
      await addDeadLetters('policy', 2, 1_000_000)
      const sut = operatorOf('policy')
      await expect(sut.listDeadLetters()).rejects.toMatchObject({
        constructor: RabbitMqDeadLetterQueueUnsafe,
        deliveryLimit: limit,
        help: expect.stringContaining(
          `set_policy dead-letters '^policy$' '{"delivery-limit": 1000000}'`
        )
      })
      expect(await countOf('policy')).toEqual(2)
    })
  })

  describe('when the connection is lost after dead letters were replayed', () => {
    it('should have removed all that it said were done', async () => {
      await addDeadLetters(DEAD_LETTERS, 20, 1_000_000)
      const proxy = new TcpProxy(connectionString)
      await proxy.listen()
      const sut = operatorOf(DEAD_LETTERS, {
        connectionString: proxy.connectionString
      })
      const ids = await idsOf(sut)
      const told: string[] = []
      const error = (await sut
        .replayDeadLetters({
          ids,
          onChanging: id => {
            told.push(id)
            if (told.length === 6) {
              proxy.drop()
            }
          }
        })
        .catch((thrown: unknown) => thrown)) as DeadLettersIncomplete

      expect(error).toBeInstanceOf(DeadLettersIncomplete)
      const done = told.slice(0, 5)
      expect(error.changed).toEqual(done)
      expect(told).toHaveLength(6)
      const left = await idsOf(operatorOf(DEAD_LETTERS))
      expect(left.filter(id => done.includes(id))).toEqual([])
      expect(left).toHaveLength(15)
      const copies = await countOf(SERVICE)
      expect(copies).toBeGreaterThanOrEqual(5)
      expect(copies).toBeLessThanOrEqual(error.inDoubt ? 6 : 5)
      await proxy.close()
    })
  })

  describe('when RabbitMQ never confirms a copy', () => {
    it('should give up, name the one in doubt, and put back the others', async () => {
      await addDeadLetters(DEAD_LETTERS, 3, 1_000_000)
      const proxy = new TcpProxy(connectionString)
      await proxy.listen()
      const sut = operatorOf(
        DEAD_LETTERS,
        { connectionString: proxy.connectionString },
        { replayTimeoutMs: 300 }
      )
      const ids = await idsOf(sut)
      proxy.loseConfirms = true
      await expect(sut.replayDeadLetters({ ids })).rejects.toMatchObject({
        constructor: DeadLettersIncomplete,
        changed: [],
        inDoubt: expect.any(String)
      })
      expect(await countOf(DEAD_LETTERS)).toEqual(3)
      expect(await countOf(SERVICE)).toEqual(1)
      await proxy.close()
    })
  })

  describe('when RabbitMQ moved a message itself, since it was never settled', () => {
    const moveByLimit = async (
      source: string,
      headers: Record<string, unknown>
    ) => {
      await addDeadLetters(DEAD_LETTERS, 0, 1_000_000)
      await channel.assertQueue(source, {
        arguments: {
          'x-queue-type': 'quorum',
          'x-delivery-limit': 1,
          'x-dead-letter-exchange': '',
          'x-dead-letter-routing-key': DEAD_LETTERS
        }
      })
      addDeadLetter(source, 'moved', { headers })
      await channel.waitForConfirms()
      while (!(await countOf(DEAD_LETTERS))) {
        if (await countOf(source)) {
          await cutOffOnce(source)
        }
      }
    }

    const cutOffOnce = async (queue: string) => {
      const cut = await connect(connectionString)
      const cutChannel = await cut.createChannel()
      await new Promise<void>((resolve, reject) => {
        cutChannel.consume(queue, () => resolve()).catch(reject)
      })
      await cut.close()
    }

    it('should be of the service it was moved from, and replayed without its counts', async () => {
      const source = 'moved-by-limit'
      await moveByLimit(source, { failedAttempts: 3 })
      const sut = operatorOf(DEAD_LETTERS, {
        queueName: source,
        managementUrl: countsEveryLook ? managementUrl : undefined
      })
      const { deadLetters, others } = await sut.listDeadLetters()
      expect(others).toEqual([])
      expect(deadLetters).toEqual([
        expect.objectContaining({ messageId: 'moved', error: undefined })
      ])
      await sut.replayDeadLetters({ ids: deadLetters.map(({ id }) => id) })
      await until(source, 1)
      const replayed = await channel.get(source, { noAck: true })
      expect(replayed && replayed.properties.headers).toEqual({})
    })

    it('should be unknown if its sender claims another service', async () => {
      const source = 'forged-failure'
      await moveByLimit(source, {
        [FAILURE_HEADER]: toFailureHeader(
          createMessageFailure(new Error('Refused'), {
            endpoint: SERVICE,
            failedAttempts: 1,
            messageId: 'moved'
          })
        )
      })
      for (const queueName of [source, SERVICE]) {
        const sut = operatorOf(DEAD_LETTERS, { queueName })
        const { deadLetters, others } = await sut.listDeadLetters()
        expect(deadLetters).toEqual([])
        expect(others).toEqual([{ count: 1 }])
      }
    })
  })

  describe('when someone else holds dead letters', () => {
    it('should say that it cannot see all of them', async () => {
      await addDeadLetters(DEAD_LETTERS, 3, 1_000_000)
      const holder = await connection.createChannel()
      await new Promise<void>((resolve, reject) => {
        holder.consume(DEAD_LETTERS, () => resolve()).catch(reject)
      })
      const sut = operatorOf(DEAD_LETTERS)
      expect(await sut.listDeadLetters()).toMatchObject({
        deadLetters: [],
        incomplete: true
      })
      await holder.close()
      await until(DEAD_LETTERS, 3)
      // The broker may still count the consumer for a moment
      let list = await sut.listDeadLetters()
      while (list.incomplete) {
        list = await sut.listDeadLetters()
      }
      expect(list.others).toEqual([])
      expect(list.deadLetters).toHaveLength(3)
    })
  })

  describe('when there is no dead letter queue', () => {
    it('should say so', async () => {
      await expect(operatorOf('missing').listDeadLetters()).rejects.toThrow(
        'RabbitMQ queue missing'
      )
    })
  })
})
