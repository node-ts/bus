import {
  Bus,
  BusInstance,
  deadLetter,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  Logger,
  retry,
  sleep
} from '@node-ts/bus-core'
import {
  defineCommand,
  Message,
  MessageAttributes
} from '@node-ts/bus-messages'
import {
  DeadLetteredMessageWithHeaders,
  transportCrashTests
} from '@node-ts/bus-test'
import { Channel, ChannelModel, connect, GetMessage } from 'amqplib'
import { EventEmitter, once } from 'node:events'
import { join } from 'node:path'
import { Mock } from 'typemoq'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqQueueType } from './rabbitmq-transport-configuration'

const connectionString =
  process.env.RABBITMQ_URL || 'amqp://guest:guest@0.0.0.0'

/**
 * Not `TestCommand`, which other test files send on the same broker at the same time
 */
const AbandonedTestCommand = defineCommand(
  '@node-ts/bus-rabbitmq/abandoned-test-command'
)<{ value: string }>()

const CONCURRENCY = 5
const MESSAGE_COUNT = 20
/**
 * More than the limit on abandoned deliveries
 */
const RESTARTS = 12

describe('RabbitMqTransport abandoned messages', () => {
  jest.setTimeout(60_000)

  let connection: ChannelModel
  let channel: Channel
  const queueNames = new Set<string>()

  beforeAll(async () => {
    connection = await connect(connectionString)
    channel = await connection.createChannel()
  })

  afterAll(async () => {
    for (const queueName of queueNames) {
      await deleteQueues(queueName)
    }
    await connection.close()
  })

  const deleteQueues = async (queueName: string) => {
    await channel.deleteQueue(queueName)
    await channel.deleteQueue(deadLetterQueueOf(queueName))
  }

  const deadLetterQueueOf = (queueName: string) => `${queueName}-dead-letter`

  const createTransport = (queueName: string, queueType: RabbitMqQueueType) => {
    queueNames.add(queueName)
    return new RabbitMqTransport({
      queueName,
      queueType,
      deadLetterQueueName: deadLetterQueueOf(queueName),
      connectionString
    })
  }

  /**
   * Builds a bus on a queue of its own, which only receives what's sent straight to that
   */
  const createBus = (
    transport: RabbitMqTransport,
    handle: (value: string) => Promise<void> | void,
    concurrency = 1
  ) =>
    Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(transport)
      .withConcurrency(concurrency)
      .withHandler(
        handlerFor(AbandonedTestCommand, async ({ value }) => handle(value))
      )
      .withRecoverability(({ failedAttempts }) =>
        failedAttempts < 2 ? retry(0) : deadLetter()
      )

  const provision = async (queueName: string, queueType: RabbitMqQueueType) => {
    const bus = createBus(
      createTransport(queueName, queueType),
      () => undefined
    ).build()
    await bus.provision()
    await bus.dispose()
    await channel.purgeQueue(queueName)
    await channel.purgeQueue(deadLetterQueueOf(queueName))
  }

  const sendRaw = (
    queueName: string,
    value: string,
    headers: Record<string, unknown> = {}
  ) =>
    channel.sendToQueue(
      queueName,
      Buffer.from(JSON.stringify(AbandonedTestCommand({ value }))),
      { headers, messageId: value }
    )

  /**
   * Waits for a message on a queue, then takes all of them
   */
  const takeAll = async (queue: string): Promise<GetMessage[]> => {
    const messages: GetMessage[] = []
    while (true) {
      const message = await channel.get(queue, { noAck: true })
      if (message) {
        messages.push(message)
      } else if (messages.length) {
        return messages
      } else {
        await sleep(50)
      }
    }
  }

  describe.each<[RabbitMqQueueType]>([['quorum'], ['classic']])(
    'with a %s queue',
    queueType => {
      beforeAll(async () => {
        // A run that was interrupted leaves its messages
        for (const concurrency of [1, 5]) {
          await deleteQueues(
            `@node-ts/bus-test-crash-${concurrency}-${queueType}`
          )
        }
      })

      transportCrashTests(
        queueName => createTransport(`${queueName}-${queueType}`, queueType),
        join(__dirname, 'test/crashing-service.mts'),
        { CONNECTION_STRING: connectionString, QUEUE_TYPE: queueType },
        async queueName =>
          (await takeAll(deadLetterQueueOf(`${queueName}-${queueType}`))).map(
            ({ content, properties }): DeadLetteredMessageWithHeaders => ({
              message: JSON.parse(content.toString()) as Message,
              attributes: {
                messageId: properties.messageId,
                correlationId: properties.correlationId,
                attributes: JSON.parse(properties.headers!.attributes),
                stickyAttributes: JSON.parse(
                  properties.headers!.stickyAttributes
                )
              } as MessageAttributes,
              headers: properties.headers!,
              failure: fromFailureHeader(properties.headers![FAILURE_HEADER])
            })
          )
      )

      describe('when it starts and stops more often than the limit without reading the messages it receives', () => {
        const queueName = `@node-ts/bus-rabbitmq-restarts-${queueType}-test`
        const values = Array.from({ length: MESSAGE_COUNT }, (_, i) => `${i}`)
        const handled: string[] = []
        let bus: BusInstance

        beforeAll(async () => {
          await provision(queueName, queueType)
          values.forEach(value => sendRaw(queueName, value))
          for (let restart = 0; restart < RESTARTS; restart++) {
            const transport = createTransport(queueName, queueType)
            const restarted = createBus(
              transport,
              () => undefined,
              CONCURRENCY
            ).build()
            await restarted.initialize()
            await transport.start()
            while (
              (await channel.checkQueue(queueName)).messageCount >
              MESSAGE_COUNT - CONCURRENCY
            ) {
              await sleep(10)
            }
            await transport.stop()
            await restarted.dispose()
          }
          const events = new EventEmitter()
          bus = createBus(
            createTransport(queueName, queueType),
            value => {
              handled.push(value)
              if (handled.length === MESSAGE_COUNT) {
                events.emit('handled')
              }
            },
            CONCURRENCY
          ).build()
          await bus.initialize()
          const allHandled = once(events, 'handled')
          await bus.start()
          await Promise.race([allHandled, sleep(10_000)])
        })

        afterAll(async () => bus.dispose())

        it('should handle every message once', () => {
          expect(handled.sort((a, b) => Number(a) - Number(b))).toEqual(values)
        })

        it('should dead-letter none', async () => {
          const { messageCount } = await channel.checkQueue(
            deadLetterQueueOf(queueName)
          )
          expect(messageCount).toEqual(0)
        })
      })

      describe('when a client sends a message with the headers that the broker counts deliveries in', () => {
        const queueName = `@node-ts/bus-rabbitmq-counted-by-client-${queueType}-test`
        const counts = { 'x-delivery-count': 50, 'x-acquired-count': 50 }
        const received: Record<string, unknown>[] = []
        let deadLettered: Record<string, unknown>
        let bus: BusInstance

        beforeAll(async () => {
          await provision(queueName, queueType)
          bus = createBus(createTransport(queueName, queueType), () => {
            const { raw } = bus.getHandlingContext()!
            received.push((raw as GetMessage).properties.headers!)
            throw new Error('Handler failed')
          }).build()
          await bus.initialize()
          await bus.start()
          sendRaw(queueName, 'counted', { ...counts, tenant: 'a' })
          const [message] = await takeAll(deadLetterQueueOf(queueName))
          deadLettered = message.properties.headers!
        })

        afterAll(async () => bus.dispose())

        it('should handle it, and leave them out of its retry', () => {
          expect(received).toHaveLength(2)
          expect(received[1]).toMatchObject({ tenant: 'a', failedAttempts: 1 })
          expect(Object.keys(received[1])).toEqual(
            expect.not.arrayContaining(Object.keys(counts))
          )
        })

        it('should leave them out of its dead letter', () => {
          expect(fromFailureHeader(deadLettered[FAILURE_HEADER])).toMatchObject(
            {
              failedAttempts: 2,
              error: { message: 'Handler failed' }
            }
          )
          expect(Object.keys(deadLettered)).toEqual(
            expect.not.arrayContaining([
              ...Object.keys(counts),
              'droppedHeaders'
            ])
          )
        })
      })

      describe.each([[0], [50]])(
        'when a message for which a client set those to %p is delivered again',
        clientCount => {
          const queueName = `@node-ts/bus-rabbitmq-counted-again-${queueType}-test`
          let abandonedDeliveries: number | undefined
          let bus: BusInstance

          beforeAll(async () => {
            await provision(queueName, queueType)
            sendRaw(queueName, 'counted', {
              'x-delivery-count': clientCount,
              'x-acquired-count': clientCount
            })
            let message: GetMessage | false = false
            while (!message) {
              message = await channel.get(queueName)
            }
            channel.nack(message)

            const events = new EventEmitter()
            bus = createBus(createTransport(queueName, queueType), () => {
              ;({ abandonedDeliveries } = bus.getHandlingContext()!)
              events.emit('handled')
            }).build()
            await bus.initialize()
            const handled = once(events, 'handled')
            await bus.start()
            await Promise.race([handled, sleep(10_000)])
          })

          afterAll(async () => bus.dispose())

          it('should count its deliveries, whatever the client said', () => {
            expect(abandonedDeliveries).toEqual(1)
          })
        }
      )
    }
  )

  describe('when messages are delivered again by a classic queue that has no room for the copies that count them', () => {
    const queueName = '@node-ts/bus-rabbitmq-full-while-counting-test'
    const abandoned: Record<string, number | undefined> = {}
    let bus: BusInstance

    beforeAll(async () => {
      await provision(queueName, 'classic')
      await channel.deleteQueue(queueName)
      await channel.assertQueue(queueName, {
        arguments: { 'x-max-length': 1, 'x-overflow': 'reject-publish' }
      })
      // Whichever order they're delivered in, one that was returned has another behind it
      sendRaw(queueName, 'returned')
      const returned = await channel.get(queueName)
      sendRaw(queueName, 'also returned')
      const alsoReturned = await channel.get(queueName)
      sendRaw(queueName, 'new')
      channel.nack(returned as GetMessage)
      channel.nack(alsoReturned as GetMessage)
      const events = new EventEmitter()
      bus = createBus(createTransport(queueName, 'classic'), value => {
        abandoned[value] = bus.getHandlingContext()!.abandonedDeliveries
        if (Object.keys(abandoned).length === 3) {
          events.emit('handled')
        }
      }).build()
      await bus.initialize()
      const handled = once(events, 'handled')
      await bus.start()
      await handled
    })

    afterAll(async () => bus.dispose())

    it('should handle them, counted, rather than wait for room', () => {
      expect(abandoned).toEqual({ returned: 1, 'also returned': 1, new: 0 })
    })
  })
})
