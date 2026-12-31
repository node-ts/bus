import { PubSub, v1 } from '@google-cloud/pubsub'
import {
  BusInstance,
  defaultRecoverability,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  TransportMessage
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { GooglePubSubMessage } from './google-pubsub-message'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { GooglePubSubTransportConfiguration } from './google-pubsub-transport-configuration'
import { configureBus, takeAll } from './test'

/**
 * Tests what the emulator can't show, on a Google Cloud project that's only for tests. They're skipped unless these are set,
 * and `PUBSUB_EMULATOR_HOST` isn't:
 *   - `GOOGLE_APPLICATION_CREDENTIALS`: the key of an account with `roles/pubsub.admin` in that project
 *   - `GOOGLE_PUBSUB_TEST_PROJECT`: its id
 *   - `GOOGLE_PUBSUB_TEST_PREFIX`: what the name of everything they create begins with. The default is `bus-test`.
 *   - `GOOGLE_PUBSUB_TEST_LONG`: `true` to also wait for a retry of 33 minutes
 */
const {
  GOOGLE_APPLICATION_CREDENTIALS,
  GOOGLE_PUBSUB_TEST_PROJECT: projectId = '',
  GOOGLE_PUBSUB_TEST_PREFIX = 'bus-test',
  GOOGLE_PUBSUB_TEST_LONG,
  PUBSUB_EMULATOR_HOST
} = process.env

const isEnabled =
  !!GOOGLE_APPLICATION_CREDENTIALS && !!projectId && !PUBSUB_EMULATOR_HOST
const describeReal = isEnabled ? describe : describe.skip
const describeLong =
  isEnabled && GOOGLE_PUBSUB_TEST_LONG === 'true' ? describe : describe.skip

const LONG_DELAY_MS = 33 * 60_000

jest.setTimeout(300_000)

const prefix = `${GOOGLE_PUBSUB_TEST_PREFIX}-${randomUUID().slice(0, 8)}`
const topicPath = (name: string) => `projects/${projectId}/topics/${name}`
const subscriptionPath = (name: string) =>
  `projects/${projectId}/subscriptions/${name}`

const createCommand = (name: string) =>
  defineCommand(`@${prefix}/${name}`)<{ value: string }>()

const createTransport = (
  queueName: string,
  configuration: Partial<GooglePubSubTransportConfiguration> = {}
) =>
  new GooglePubSubTransport({
    queueName: `${prefix}-${queueName}`,
    deadLetterQueueName: `${prefix}-${queueName}`,
    projectId,
    ...configuration
  })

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

describeReal('GooglePubSubTransport on Google Cloud', () => {
  let pubsub: PubSub

  beforeAll(() => {
    pubsub = new PubSub({ projectId })
  })

  afterAll(async () => {
    const [subscriptions] = await pubsub.getSubscriptions()
    const [topics] = await pubsub.getTopics()
    const isOwn = ({ name }: { name: string }) =>
      name.split('/').pop()!.startsWith(prefix)
    await Promise.all(subscriptions.filter(isOwn).map(async s => s.delete()))
    await Promise.all(topics.filter(isOwn).map(async t => t.delete()))
    await pubsub.close()
  })

  describe('when messages are sent, retried, replied to and dead-lettered', () => {
    const Work = createCommand('work')
    const Reply = createCommand('reply')
    const handled = new EventEmitter()
    const attempts: string[] = []
    let sut: BusInstance

    beforeAll(async () => {
      sut = configureBus(createTransport('flow'))
        .withHandler(
          handlerFor(Work, async ({ value }, _attributes, ctx) => {
            attempts.push(value)
            if (value === 'fail') {
              throw new Error('ä'.repeat(9_000))
            }
            await ctx.reply(Reply({ value }))
          })
        )
        .withHandler(
          handlerFor(Reply, ({ value }) => {
            handled.emit(value)
          })
        )
        .withRecoverability(
          defaultRecoverability({ maxAttempts: 3, delay: 1_500 })
        )
        .build()
      await sut.provision()
      await sut.initialize()
      await sut.start()
    })

    afterAll(async () => {
      await sut.dispose()
    })

    it('should provision again without changing anything', async () => {
      await expect(sut.provision()).resolves.toBeDefined()
    })

    it('should deliver a reply', async () => {
      const replied = once(handled, 'reply')
      await sut.send(Work({ value: 'reply' }))
      await expect(replied).resolves.toBeDefined()
    })

    it('should retry, then dead-letter a message with its failure, which can be replayed', async () => {
      await sut.send(Work({ value: 'fail' }))
      let ids: string[] = []
      while (!ids.length) {
        const { deadLetters } = await sut.listDeadLetters()
        ids = deadLetters.map(({ id }) => id)
      }
      expect(attempts.filter(value => value === 'fail')).toHaveLength(3)
      const { changed } = await sut.replayDeadLetters({ ids })
      expect(changed).toEqual(ids)
      while (attempts.filter(value => value === 'fail').length < 6) {
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      // Its next copy, so that it's gone from the queue when the bus is disposed
      const [again] = await takeAll(
        pubsub,
        subscriptionPath(`${prefix}-flow.dlq`)
      )
      expect(fromFailureHeader(again.attributes[FAILURE_HEADER])).toMatchObject(
        { failedAttempts: 3 }
      )
    })
  })

  describe('when a message is as large as it can be', () => {
    const Large = createCommand('large')
    let transport: GooglePubSubTransport
    let bus: BusInstance

    beforeAll(async () => {
      transport = createTransport('limits')
      bus = configureBus(transport)
        .withHandler(handlerFor(Large, () => undefined))
        .build()
      await bus.provision()
      await bus.initialize()
      await transport.start()
    })

    afterAll(async () => {
      await transport.stop()
      await bus.dispose()
    })

    const accepted: [string, string, Record<string, string>][] = [
      [
        '88 attributes',
        'x',
        Object.fromEntries(
          // messageId, correlationId, sentAt and replyTo are the others
          Array.from({ length: 84 }, (_, i) => [`h${i}`, 'x'.repeat(1_024)])
        )
      ],
      ['a name of 256 bytes', 'x', { ['h'.repeat(256)]: 'x' }],
      ['9.97 MB', 'x'.repeat(9_970_000), {}]
    ]

    it.each(accepted)(
      'should send, retry and dead-letter one with %s',
      async (_, value, headers) => {
        const command = Large({ value })
        const attributes = {
          messageId: randomUUID(),
          correlationId: randomUUID(),
          sentAt: new Date().toISOString(),
          replyTo: transport.returnAddress,
          attributes: {},
          stickyAttributes: {}
        }
        transport.assertSendable({ message: command, attributes, headers })
        await transport.send(command, attributes, { headers })
        await transport.returnMessage(await readNext(transport), 1_500)
        const retried = await readNext(transport)
        expect(retried.failedAttempts).toEqual(1)
        expect(retried.raw.attributes).toMatchObject(headers)
        await transport.fail(retried, {
          error: { name: 'Error', message: 'x', stack: 'x'.repeat(8_000) },
          failedAttempts: 2,
          failedAt: new Date().toISOString(),
          endpoint: transport.endpointName,
          messageId: attributes.messageId
        })
        const [dead] = await takeAll(
          pubsub,
          subscriptionPath(`${prefix}-limits.dlq`)
        )
        expect(dead.data.length).toBeGreaterThanOrEqual(value.length)
        expect(
          fromFailureHeader(dead.attributes[FAILURE_HEADER])
        ).toMatchObject({ failedAttempts: 2 })
      }
    )
  })

  describe('when one message has a backlog', () => {
    const MESSAGES_PER_REQUEST = 1_000
    const SECONDS = 15

    it.each([
      // A handler that takes 5 ms gets through 160 or so a second
      [1, 3_000, 60],
      [10, 10_000, 300],
      [50, 15_000, 300]
    ])(
      'should keep %i workers busy',
      async (concurrency, messageCount, perSecond) => {
        const Backlog = createCommand(`backlog-${concurrency}`)
        const handled = new Set<string>()
        const bus = configureBus(createTransport(`backlog-${concurrency}`))
          .withHandler(
            handlerFor(Backlog, async ({ value }) => {
              await new Promise(resolve => setTimeout(resolve, 5))
              handled.add(value)
            })
          )
          .withConcurrency(concurrency)
          .build()
        const [plan] = await bus.provision()
        await bus.initialize()
        const topic = plan.resources
          .map(({ name }) => name)
          .find(
            name =>
              name.includes('/topics/') &&
              name.endsWith(`backlog-${concurrency}`)
          )!
        const client = new v1.PublisherClient({
          ...(await pubsub.getClientConfig())
        })
        for (let i = 0; i < messageCount; i += MESSAGES_PER_REQUEST) {
          await client.publish({
            topic,
            messages: Array.from({ length: MESSAGES_PER_REQUEST }, (_, j) => ({
              data: Buffer.from(
                JSON.stringify(Backlog({ value: String(i + j) }))
              )
            }))
          })
        }
        await client.close()
        const startedAt = Date.now()
        await bus.start()
        while (
          Date.now() - startedAt < SECONDS * 1_000 &&
          handled.size < messageCount
        ) {
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        const rate = (handled.size * 1_000) / (Date.now() - startedAt)
        await bus.dispose()
        // Google takes 3 to 5 seconds until it answers the first polls of a new subscription, which is part of it
        expect(rate).toBeGreaterThan(perSecond)
      }
    )
  })

  describe('when polls are aborted while messages arrive', () => {
    const MESSAGE_COUNT = 100
    const Counted = createCommand('counted')

    it('should lose none', async () => {
      const transport = createTransport('aborts', { ackDeadlineSeconds: 10 })
      const received = new Map<string, number>()
      const all = new EventEmitter()
      const bus = configureBus(transport)
        .withHandler(
          handlerFor(Counted, ({ value }) => {
            received.set(value, (received.get(value) ?? 0) + 1)
            if (received.size === MESSAGE_COUNT) {
              all.emit('received')
            }
          })
        )
        .withConcurrency(5)
        .build()
      await bus.provision()
      await bus.initialize()
      const receivedAll = once(all, 'received')
      const sending = (async () => {
        for (let i = 0; i < MESSAGE_COUNT; i++) {
          await bus.send(Counted({ value: String(i) }))
        }
      })()
      for (let i = 0; i < 10; i++) {
        await bus.start()
        await new Promise(resolve => setTimeout(resolve, 300))
        await bus.stop()
      }
      await sending
      await bus.start()
      await receivedAll
      expect(received.size).toEqual(MESSAGE_COUNT)
      await bus.dispose()
    })
  })

  describe('when a service handles 50 messages', () => {
    it('should send and receive within a few seconds', async () => {
      const commands = Array.from({ length: 50 }, (_, i) =>
        createCommand(`many-${i}`)
      )
      const handled = new EventEmitter()
      const configuration = configureBus(createTransport('many'))
      commands.forEach(command =>
        configuration.withHandler(
          handlerFor(command, ({ value }) => {
            handled.emit(value)
          })
        )
      )
      const bus = configuration.build()
      await bus.provision()
      await bus.initialize()
      await bus.start()
      await new Promise(resolve => setTimeout(resolve, 5_000))
      const times: number[] = []
      for (let i = 0; i < 30; i++) {
        const value = randomUUID()
        const received = once(handled, value)
        const startedAt = Date.now()
        await bus.send(commands[i]({ value }))
        await received
        times.push(Date.now() - startedAt)
      }
      times.sort((a, b) => a - b)
      expect(times[15]).toBeLessThan(2_000)
      await bus.dispose()
    })
  })

  describe('when deliveries are counted', () => {
    const Abandoned = createCommand('abandoned')

    it('should count those that ended without the message being settled', async () => {
      const transport = createTransport('counts')
      const bus = configureBus(transport)
        .withHandler(handlerFor(Abandoned, () => undefined))
        .build()
      await bus.provision()
      await bus.initialize()
      await transport.start()
      const client = new v1.SubscriberClient({
        ...(await pubsub.getClientConfig())
      })
      await bus.send(Abandoned({ value: 'x' }))
      const counts: (number | undefined)[] = []
      for (let i = 0; i < 4; i++) {
        const { raw, abandonedDeliveries } = await readNext(transport)
        counts.push(abandonedDeliveries)
        await client.modifyAckDeadline({
          subscription: raw.subscription,
          ackIds: [raw.ackId],
          ackDeadlineSeconds: 0
        })
      }
      await client.close()
      await transport.stop()
      await bus.dispose()
      // Pub/Sub only promises an approximate count
      expect(counts[0]).toEqual(0)
      expect(counts[3]).toBeGreaterThanOrEqual(2)
    })
  })

  describe('when a topic is missing', () => {
    it('should name it', async () => {
      const transport = createTransport('missing')
      const bus = configureBus(transport).asSendOnly().build()
      await bus.initialize()
      const Unknown = createCommand('unknown')
      await expect(bus.send(Unknown({ value: 'x' }))).rejects.toThrow(
        topicPath(`${prefix}.unknown`)
      )
      await bus.dispose()
    })
  })
})

describeLong('GooglePubSubTransport on Google Cloud', () => {
  describe('when a retry is due in 33 minutes', () => {
    it(
      'should hide it for longer than Pub/Sub can hold a message, and count nothing for that',
      async () => {
        const Late = createCommand('late')
        const transport = createTransport('late')
        const bus = configureBus(transport)
          .withHandler(handlerFor(Late, () => undefined))
          .build()
        const pubsub = new PubSub({ projectId })
        try {
          await bus.provision()
          await bus.initialize()
          await transport.start()
          await bus.send(Late({ value: 'late' }))
          const startedAt = Date.now()
          await transport.returnMessage(
            await readNext(transport),
            LONG_DELAY_MS
          )
          const message = await readNext(transport)
          const waitedMs = Date.now() - startedAt
          await transport.deleteMessage(message)
          await transport.stop()
          expect(waitedMs).toBeGreaterThanOrEqual(LONG_DELAY_MS)
          expect(waitedMs).toBeLessThan(LONG_DELAY_MS + 60_000)
          expect([message.failedAttempts, message.abandonedDeliveries]).toEqual(
            [1, 0]
          )
        } finally {
          await bus.dispose()
          const [subscriptions] = await pubsub.getSubscriptions()
          const [topics] = await pubsub.getTopics()
          const isOwn = ({ name }: { name: string }) => name.includes(prefix)
          await Promise.all(
            subscriptions.filter(isOwn).map(async s => s.delete())
          )
          await Promise.all(topics.filter(isOwn).map(async t => t.delete()))
          await pubsub.close()
        }
      },
      LONG_DELAY_MS + 300_000
    )
  })
})
