import {
  Bus,
  BusConfiguration,
  BusInstance,
  deadLetter,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  MessageFailure,
  retry,
  sleep
} from '@node-ts/bus-core'
import { Command } from '@node-ts/bus-messages'
import { Channel, ChannelModel, connect, ConsumeMessage } from 'amqplib'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { MAX_HEADERS, sizeOfHeaders } from './headers-size'
import { withLimits } from './rabbitmq-limits'
import { RabbitMqTransport } from './rabbitmq-transport'
import {
  createUser,
  deleteUser,
  EventLogger,
  getQueues,
  messageTypes,
  TcpProxy,
  TestSettlingJob
} from './test'

jest.setTimeout(30_000)

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'
const queueName = '@node-ts/bus-rabbitmq-settling-test'
const deadLetterQueueName = `${queueName}-dead-letter`
const healthy = ['1', '2', '3', '4', '5']
const NESTED_JSON = `${'['.repeat(5_000)}${']'.repeat(5_000)}`

/**
 * What the bus sends while its messages are settled. Other tests can run at the same time, so none is shared with them.
 */
class TestSettlingTask extends Command {
  static NAME = '@node-ts/bus-rabbitmq/test-settling-task'
  $name = TestSettlingTask.NAME
  $version = 0

  constructor(readonly value: string) {
    super()
  }
}

describe('RabbitMqTransport settling', () => {
  let connection: ChannelModel
  let channel: Channel
  let proxy: TcpProxy
  let sut: RabbitMqTransport
  let bus: BusInstance | undefined
  let logger: EventLogger
  /**
   * The value of each job a handler was called with, in order
   */
  let handled: string[]
  const handlings = new EventEmitter()

  /**
   * Resolves once the condition is true, checking it after each handled job
   */
  const handledUntil = async (condition: () => boolean) => {
    while (!condition()) {
      await once(handlings, 'handled')
    }
  }
  const allHealthyHandled = async () =>
    handledUntil(() => healthy.every(value => handled.includes(value)))
  const timesHandled = (value: string) =>
    handled.filter(v => v === value).length

  /**
   * Starts the bus under test through the proxy, with one worker, whose handler throws for the job `bad`
   */
  const startBus = async ({
    policy = () => deadLetter(),
    configure = c => c,
    onHandled = () => undefined,
    persistentMessages,
    // In the 256 ms retry queue
    deadLetterRetryDelayMs = 200
  }: {
    policy?: Parameters<BusConfiguration['withRecoverability']>[0]
    configure?: (c: BusConfiguration) => BusConfiguration
    onHandled?: (value: string) => unknown
    persistentMessages?: boolean
    deadLetterRetryDelayMs?: number
  } = {}) => {
    sut = new RabbitMqTransport(
      withLimits(
        {
          queueName,
          deadLetterQueueName,
          connectionString: proxy.connectionString,
          persistentMessages,
          connectionRecovery: { initialDelay: 20, maxDelay: 100, jitter: 0 }
        },
        { stopTimeoutMs: 200, deadLetterRetryDelayMs, copyRefusedPauseMs: 50 }
      )
    )
    bus = configure(
      Bus.configure()
        .withMessageTypes(messageTypes)
        .withTransport(sut)
        .withLogger(() => logger)
        .withConcurrency(1)
        .withRecoverability(policy)
        .withHandler(
          handlerFor(TestSettlingJob, async ({ value }) => {
            handled.push(value)
            handlings.emit('handled')
            await onHandled(value)
            if (value === 'bad') {
              throw new Error(`Failure ${timesHandled('bad')}`)
            }
          })
        )
    ).build()
    await bus.initialize()
    await bus.start()
    // Opens the channel copies are sent on, before a test holds back the broker's replies
    await bus.send(new TestSettlingTask('first'))
    return bus
  }

  const enqueue = (
    value: string,
    options: Parameters<Channel['sendToQueue']>[2] = {}
  ) =>
    channel.sendToQueue(
      queueName,
      Buffer.from(JSON.stringify(new TestSettlingJob(value))),
      { messageId: `${value}-id`, persistent: true, ...options }
    )

  const enqueueBadAheadOfHealthy = () => {
    enqueue('bad')
    healthy.forEach(value => enqueue(value))
  }

  const nextMessage = async (queue: string): Promise<ConsumeMessage> => {
    const consumer = await connection.createChannel()
    const message = await new Promise<ConsumeMessage>((resolve, reject) => {
      consumer
        .consume(queue, received => resolve(received!), { noAck: true })
        .catch(reject)
    })
    await consumer.close()
    return message
  }

  /**
   * Resolves once the broker reports the number of messages that were delivered from the service queue and not acked
   */
  const unacked = async (count: number) => {
    let reported: number | undefined
    while (reported !== count) {
      await sleep(100)
      const [queue] = (await getQueues(queueName)).filter(
        ({ name }) => name === queueName
      )
      reported = queue.messages_unacknowledged
    }
  }

  const failureOf = ({ properties }: ConsumeMessage) =>
    fromFailureHeader(properties.headers?.[FAILURE_HEADER])

  const messageCount = async (queue: string) =>
    (await channel.checkQueue(queue)).messageCount

  const failureAt = (failedAt?: string) =>
    ({
      error: { name: 'Error', message: 'Earlier failure' },
      failedAttempts: 3,
      endpoint: queueName,
      failedAt
    }) as MessageFailure

  /**
   * Declares the queues again, since tests delete them
   */
  const provision = async () => {
    const instance = Bus.configure()
      .withMessageTypes(messageTypes)
      .withTransport(
        new RabbitMqTransport({
          queueName,
          deadLetterQueueName,
          connectionString
        })
      )
      .withLogger(() => new EventLogger())
      .withHandler(handlerFor(TestSettlingJob, () => undefined))
      .build()
    await instance.provision()
    await instance.dispose()
  }

  beforeAll(async () => {
    connection = await connect(connectionString)
  })

  beforeEach(async () => {
    channel = await connection.createChannel()
    await channel.deleteQueue(deadLetterQueueName)
    await channel.assertExchange(TestSettlingTask.NAME, 'fanout')
    await provision()
    await channel.purgeQueue(queueName)
    proxy = new TcpProxy(connectionString)
    await proxy.listen()
    logger = new EventLogger()
    handled = []
  })

  afterEach(async () => {
    proxy.holdReplies = false
    proxy.release()
    await bus?.dispose()
    bus = undefined
    await proxy.close()
    await channel.close()
  })

  afterAll(async () => {
    channel = await connection.createChannel()
    for (const { name } of await getQueues(queueName)) {
      await channel.deleteQueue(name)
    }
    await channel.deleteExchange(TestSettlingJob.NAME)
    await channel.deleteExchange(TestSettlingTask.NAME)
    await connection.close()
  })

  describe.each<[string, () => Promise<unknown>, () => Promise<unknown>]>([
    [
      'missing',
      async () => channel.deleteQueue(deadLetterQueueName),
      async () => channel.assertQueue(deadLetterQueueName)
    ],
    [
      'full',
      async () => {
        await channel.deleteQueue(deadLetterQueueName)
        await channel.assertQueue(deadLetterQueueName, {
          arguments: { 'x-max-length': 1, 'x-overflow': 'reject-publish' }
        })
        const filler = await connection.createConfirmChannel()
        // A classic queue may take one more than its limit
        for (let isFull = false; !isFull;) {
          filler.sendToQueue(deadLetterQueueName, Buffer.from('filler'))
          await filler.waitForConfirms().catch(() => (isFull = true))
        }
        await filler.close()
      },
      // Deleting the queue instead could lose the message, since RabbitMQ confirms what a queue has when it's deleted
      async () => channel.purgeQueue(deadLetterQueueName)
    ]
  ])('when the dead letter queue is %s', (_name, breakQueue, restoreQueue) => {
    it('should handle the messages behind a failed one, and dead-letter it once the queue takes it', async () => {
      await startBus()
      await breakQueue()
      const kept = logger.logged('The dead letter queue refused a message')
      const repeated = logger.logged('still refuses messages')
      enqueueBadAheadOfHealthy()
      await Promise.all([allHealthyHandled(), kept, repeated])

      await restoreQueue()
      const message = await nextMessage(deadLetterQueueName)
      expect(handled).toEqual(['bad', ...healthy])
      expect(failureOf(message)).toMatchObject({
        error: { message: 'Failure 1' },
        failedAttempts: 1
      })
      expect(message.properties.messageId).toEqual('bad-id')
      expect(message.properties.headers).not.toHaveProperty('deadLetterPending')
      expect(await messageCount(queueName)).toEqual(0)
      const refusals = logger.errors.filter(e =>
        e.message.includes('refused a message')
      )
      expect(refusals).toHaveLength(1)
      expect(refusals[0].message).toContain('RabbitMQ drops the message')
    })

    it('should do the same for a message that cannot be parsed', async () => {
      await startBus()
      await breakQueue()
      const kept = logger.logged('The dead letter queue refused a message')
      channel.sendToQueue(queueName, Buffer.from('{not json'), {
        messageId: 'poison'
      })
      healthy.forEach(value => enqueue(value))
      await Promise.all([allHealthyHandled(), kept])

      await restoreQueue()
      const message = await nextMessage(deadLetterQueueName)
      expect(message.content.toString()).toEqual('{not json')
      expect(failureOf(message)).toMatchObject({
        error: { name: 'ReceivedMessageInvalid' }
      })
    })
  })

  describe('when the dead letter queue is missing and the bus provisions at startup', () => {
    it('should declare it again and dead-letter the message straight away', async () => {
      await startBus({ configure: c => c.withAutoProvision() })
      await channel.deleteQueue(deadLetterQueueName)
      const declared = logger.logged('so it was declared again')
      enqueueBadAheadOfHealthy()
      await Promise.all([allHealthyHandled(), declared])

      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { message: 'Failure 1' }
      })
      expect(handled).toEqual(['bad', ...healthy])
      expect(message.properties.headers).not.toHaveProperty('x-death')
    })
  })

  describe('when a message fails with a deeply nested error', () => {
    it('should retry it, then dead-letter it', async () => {
      await startBus({
        policy: ({ failedAttempts }) =>
          failedAttempts < 2 ? retry(1) : deadLetter(),
        onHandled: value => {
          if (value === 'bad') {
            throw Object.assign(new TypeError('Fails every time'), {
              data: JSON.parse(NESTED_JSON) as unknown
            })
          }
        }
      })
      enqueue('bad')

      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { name: 'TypeError', message: 'Fails every time' },
        failedAttempts: 2
      })
      expect(timesHandled('bad')).toEqual(2)
    })
  })

  describe.each<[string, Record<string, unknown>]>([
    ['an x-death that is not a list', { 'x-death': 'abc' }],
    ['an x-death with an empty entry', { 'x-death': [null] }],
    [
      'an x-death whose count is not a number',
      {
        'x-death': [
          { exchange: `${queueName}-retry`, count: 'abc', queue: 'abc' }
        ]
      }
    ],
    [
      'a number too large to send again',
      { 'x-huge': { '!': 'double', value: -1e300 } }
    ],
    [
      'a table that amqplib reads as a type',
      { 'x-typed': { '!': 'object', value: { '!': 'bogus' } } }
    ]
  ])('when a message has %s', (_name, headers) => {
    it('should retry it, then dead-letter it', async () => {
      await startBus({
        policy: ({ failedAttempts }) =>
          failedAttempts < 2 ? retry(1) : deadLetter()
      })
      enqueue('bad', { headers })

      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { message: 'Failure 2' },
        failedAttempts: 2
      })
      expect(timesHandled('bad')).toEqual(2)
    })
  })

  describe('when the retry queue is missing', () => {
    const policy = ({ failedAttempts }: { failedAttempts: number }) =>
      failedAttempts < 3 ? retry(1) : deadLetter()

    it('should retry from the back of the service queue, up to the limit of the policy', async () => {
      await startBus({ policy })
      await channel.deleteQueue(`${queueName}-retry-64ms`)
      enqueueBadAheadOfHealthy()

      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { message: 'Failure 3' },
        failedAttempts: 3
      })
      expect(handled.slice(0, 6)).toEqual(['bad', ...healthy])
      expect(timesHandled('bad')).toEqual(3)
    })

    it('should declare it again for the next retry when the bus provisions at startup', async () => {
      await startBus({ policy, configure: c => c.withAutoProvision() })
      await channel.deleteQueue(`${queueName}-retry-64ms`)
      enqueue('bad')
      await nextMessage(deadLetterQueueName)
      expect(timesHandled('bad')).toEqual(3)
      expect(
        logger.errors.filter(e =>
          e.message.includes('The retry queue refused a message')
        )
      ).toHaveLength(1)
    })

    it('should keep a dead letter on the service queue if its queue is missing too', async () => {
      await startBus()
      await channel.deleteQueue(`${queueName}-retry-256ms`)
      await channel.deleteQueue(deadLetterQueueName)
      const kept = logger.logged('The dead letter queue refused a message')
      const repeated = logger.logged('still refuses messages')
      enqueueBadAheadOfHealthy()
      await Promise.all([allHealthyHandled(), kept, repeated])

      await channel.assertQueue(deadLetterQueueName)
      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toMatchObject({
        error: { message: 'Failure 1' }
      })
      expect(timesHandled('bad')).toEqual(1)
    })
  })

  describe('when a message has a userId and an expiration, and is transient', () => {
    beforeEach(async () =>
      startBus({ policy: () => retry(1), persistentMessages: false })
    )

    it('should leave them out of its copies, and make those persistent', async () => {
      // Without a consumer, the copy stays on the service queue once its delay ends
      const settled = once(handlings, 'handled').then(async () => sut.stop())
      enqueue('bad', {
        userId: 'guest',
        expiration: '60000',
        persistent: false
      })
      await settled
      await bus!.dispose()
      bus = undefined
      const copy = await nextMessage(queueName)
      expect(copy.properties.userId).toBeUndefined()
      expect(copy.properties.expiration).toBeUndefined()
      expect(copy.properties.deliveryMode).toEqual(2)
      expect(copy.properties.headers).toMatchObject({ failedAttempts: 1 })
    })
  })

  describe('when a sender listed more routing keys in CC', () => {
    it('should not send its copies there', async () => {
      const elsewhere = `${queueName}-elsewhere`
      await channel.assertQueue(elsewhere)
      await channel.purgeQueue(elsewhere)
      await startBus({
        policy: () => (handled.length < 3 ? retry(0) : deadLetter())
      })
      enqueue('bad', { CC: elsewhere })
      const deadLettered = await nextMessage(deadLetterQueueName)

      expect(timesHandled('bad')).toEqual(3)
      expect(deadLettered.properties.headers).not.toHaveProperty('CC')
      // Only what the sender sent
      const { messageCount } = await channel.checkQueue(elsewhere)
      await channel.deleteQueue(elsewhere)
      expect(messageCount).toEqual(1)
    })
  })

  describe('when the properties of a message are too long to send again', () => {
    it('should retry and dead-letter it without them', async () => {
      await startBus({
        policy: ({ failedAttempts }) =>
          failedAttempts < 2 ? retry(1) : deadLetter()
      })
      // Each byte that isn't valid UTF-8 is received as a character that takes three
      const longest = 'M'.repeat(255)
      proxy.garble = longest
      const other = await connect(proxy.connectionString)
      const otherChannel = await other.createChannel()
      otherChannel.sendToQueue(
        queueName,
        Buffer.from(JSON.stringify(new TestSettlingJob('bad'))),
        {
          messageId: longest,
          type: 'job',
          headers: { [longest]: 'x', 'x-nested': { [longest]: 'x' } }
        }
      )
      await otherChannel.close()
      await other.close()

      const { properties } = await nextMessage(deadLetterQueueName)
      expect(properties).toMatchObject({ messageId: undefined, type: 'job' })
      expect(properties.headers?.droppedHeaders).toHaveLength(2)
      expect(timesHandled('bad')).toEqual(2)
      expect(await messageCount(queueName)).toEqual(0)
    })
  })

  describe('when a message was sent by another user', () => {
    const username = 'bus-rabbitmq-settling-test'

    beforeEach(async () => createUser(username))
    afterEach(async () => deleteUser(username))

    it('should dead-letter it without rejecting other sends', async () => {
      const started = await startBus()
      const url = new URL(connectionString)
      url.username = username
      url.password = username
      const other = await connect(url.toString())
      const otherChannel = await other.createChannel()
      otherChannel.sendToQueue(
        queueName,
        Buffer.from(JSON.stringify(new TestSettlingJob('bad'))),
        { userId: username, expiration: '60000', messageId: 'bad-id' }
      )
      await otherChannel.close()
      await other.close()
      await Promise.all(
        healthy.map(async value => started.send(new TestSettlingTask(value)))
      )
      const { properties } = await nextMessage(deadLetterQueueName)
      expect(properties.messageId).toEqual('bad-id')
      expect(properties.userId).toBeUndefined()
      expect(properties.expiration).toBeUndefined()
      expect(proxy.connectionCount).toEqual(1)
    })
  })

  describe.each([
    ['dead-lettered', deadLetter(), deadLetterQueueName],
    ['retried', retry(60_000), `${queueName}-retry-65536ms`]
  ])(
    'when the copy of a %s message is not confirmed',
    (_name, action, copyQueue) => {
      beforeEach(async () => {
        await channel.purgeQueue(copyQueue)
        await startBus({
          policy: () => action,
          // The first use of a retry queue is checked otherwise, which would be held back too
          configure: c => c.withResourceVerification(false),
          onHandled: () => (proxy.holdReplies = handled.length === 1)
        })
        enqueue('bad')
        await nextMessage(copyQueue)
      })

      it('should only ack the original once it is', async () => {
        await unacked(1)
        proxy.holdReplies = false
        proxy.release()
        await bus!.dispose()
        bus = undefined
        expect(await messageCount(queueName)).toEqual(0)
        expect(handled).toEqual(['bad'])
      })

      it('should handle the original again if the connection is lost first', async () => {
        const again = handledUntil(() => handled.length === 2)
        await unacked(1)
        proxy.holdReplies = false
        proxy.drop()
        await again
        expect(handled).toEqual(['bad', 'bad'])
        // It's settled again too, and the copy made the first time isn't sent again
        await nextMessage(copyQueue)
        await bus!.dispose()
        bus = undefined
        expect(await messageCount(queueName)).toEqual(0)
        expect(await messageCount(copyQueue)).toEqual(0)
      })

      it('should stop within its limit, and still ack the original if it is confirmed before disconnecting', async () => {
        const startedAt = Date.now()
        await bus!.stop()
        expect(Date.now() - startedAt).toBeLessThan(3_000)

        proxy.holdReplies = false
        proxy.release()
        await bus!.dispose()
        bus = undefined
        expect(await messageCount(queueName)).toEqual(0)
      })

      it('should leave the original on the queue if it never is', async () => {
        await bus!.dispose()
        bus = undefined
        await proxy.close()
        await nextMessage(queueName)
        expect(handled).toEqual(['bad'])
      })
    }
  )

  describe('when the bus stops while a waiting dead letter is sent again', () => {
    it('should stop within its limit', async () => {
      await startBus()
      const requested = proxy.nextRequest()
      proxy.holdRequests = true
      const failedAt = new Date().toISOString()
      enqueue('bad', {
        headers: {
          [FAILURE_HEADER]: JSON.stringify(failureAt(failedAt)),
          deadLetterPending: failedAt
        }
      })
      await requested
      const startedAt = Date.now()
      await bus!.stop()
      expect(Date.now() - startedAt).toBeLessThan(3_000)
      expect(handled).toEqual([])
    })
  })

  describe('when a message has a deadLetterPending header', () => {
    const failedAt = '2026-01-01T00:00:00.000Z'

    it.each<[string, unknown, string | undefined]>([
      ['another failure', '2025-01-01T00:00:00.000Z', failedAt],
      ['no value to compare', true, failedAt],
      ['a failure without a time', undefined, undefined]
    ])(
      'should handle it if it is for %s, as a replayed message',
      async (_name, deadLetterPending, failureTime) => {
        await startBus()
        enqueue('1', {
          headers: {
            [FAILURE_HEADER]: JSON.stringify(failureAt(failureTime)),
            deadLetterPending
          }
        })
        await handledUntil(() => handled.includes('1'))
        expect(await messageCount(deadLetterQueueName)).toEqual(0)
      }
    )

    it('should dead-letter it without handling it if it is for its failure', async () => {
      await startBus()
      enqueue('1', {
        headers: {
          [FAILURE_HEADER]: JSON.stringify(failureAt(failedAt)),
          deadLetterPending: failedAt
        }
      })
      const message = await nextMessage(deadLetterQueueName)
      expect(failureOf(message)).toEqual(failureAt(failedAt))
      expect(message.properties.headers).not.toHaveProperty('deadLetterPending')
      expect(handled).toEqual([])
    })
  })

  describe('when the headers of a dead letter that waits only just fit', () => {
    it('should only leave out the marker when it is dead-lettered', async () => {
      await startBus({ deadLetterRetryDelayMs: 60_000 })
      await channel.deleteQueue(deadLetterQueueName)
      const retryQueue = `${queueName}-retry-65536ms`
      await channel.purgeQueue(retryQueue)
      const headers = {
        attributes: JSON.stringify({ large: 'x'.repeat(30_000) }),
        'x-tenant': 'acme',
        'x-large': ''
      }
      headers['x-large'] = 'x'.repeat(MAX_HEADERS - sizeOfHeaders(headers) - 10)
      enqueue('bad', { headers })

      const waiting = await nextMessage(retryQueue)
      const { deadLetterPending, ...kept } = waiting.properties.headers!
      expect(deadLetterPending).toEqual(failureOf(waiting)!.failedAt)
      expect(kept).toMatchObject({
        'x-tenant': 'acme',
        droppedHeaders: ['x-large']
      })

      await channel.assertQueue(deadLetterQueueName)
      channel.sendToQueue(retryQueue, waiting.content, {
        ...waiting.properties,
        headers: waiting.properties.headers,
        expiration: '1',
        messageId: randomUUID()
      })
      const message = await nextMessage(deadLetterQueueName)
      expect(message.properties.headers).toEqual(kept)
      expect(handled).toEqual(['bad'])
    })
  })
})
