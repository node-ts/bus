import {
  Bus,
  BusInstance,
  deadLetter,
  handlerFor,
  Logger,
  retry,
  sleep
} from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { ChannelModel, ConfirmChannel, connect, GetMessage } from 'amqplib'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { Mock } from 'typemoq'
import { RabbitMqQueueMismatch } from './error'
import { RabbitMqTransport } from './rabbitmq-transport'
import { RabbitMqQueueType } from './rabbitmq-transport-configuration'
import {
  createVirtualHost,
  deleteVirtualHost,
  getQueues,
  REPLIES,
  setDeliveryLimit,
  TcpProxy
} from './test'

const brokerUrl = process.env.RABBITMQ_URL || 'amqp://guest:guest@127.0.0.1'

const QUEUE_NAME = 'orders'
const DEAD_LETTER_QUEUE_NAME = 'dead-letter'
/**
 * How 1.x declares its service queue, which has the default type of the virtual host
 */
const VERSION_1_ARGUMENTS = {
  'x-dead-letter-exchange': 'orders-retry',
  'x-dead-letter-routing-key': 'retry'
}

const PlaceOrder = defineCommand('@node-ts/bus-rabbitmq/place-order')<{
  id: string
}>()

const ignore = () => undefined

describe('RabbitMqTransport queue types', () => {
  jest.setTimeout(60_000)

  let connection: ChannelModel
  let channel: ConfirmChannel
  let connectionString: string
  let virtualHost: string

  /**
   * Each test has a virtual host of its own, so what it declares can be listed and is removed with it
   */
  const useVirtualHost = (defaultQueueType: RabbitMqQueueType) => {
    beforeAll(async () => {
      virtualHost = `bus-rabbitmq-queue-type-${randomUUID()}`
      await createVirtualHost(virtualHost, defaultQueueType)
      const url = new URL(brokerUrl)
      url.pathname = `/${virtualHost}`
      connectionString = url.toString()
      connection = await connect(connectionString)
      channel = await connection.createConfirmChannel()
    })

    afterAll(async () => {
      await connection.close()
      await deleteVirtualHost(virtualHost)
    })
  }

  const configureBus = (
    queueType: RabbitMqQueueType | undefined,
    handle: (id: string) => void = ignore
  ) =>
    Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withTransport(
        new RabbitMqTransport({
          queueName: QUEUE_NAME,
          connectionString,
          ...(queueType && { queueType })
        })
      )
      .withHandler(handlerFor(PlaceOrder, ({ id }) => handle(id)))
      .withRecoverability(({ failedAttempts }) =>
        failedAttempts < 3 ? retry(0) : deadLetter()
      )

  const provision = async (queueType?: RabbitMqQueueType) => {
    const bus = configureBus(queueType).build()
    try {
      await bus.provision()
    } finally {
      await bus.dispose()
    }
  }

  /**
   * Sends messages straight to the service queue. A classic queue doesn't count one until it's confirmed.
   */
  const sendRaw = async (...ids: string[]) => {
    for (const id of ids) {
      channel.sendToQueue(
        QUEUE_NAME,
        Buffer.from(JSON.stringify(PlaceOrder({ id }))),
        { messageId: id, persistent: true }
      )
    }
    await channel.waitForConfirms()
  }

  const messageCount = async (queueName = QUEUE_NAME) =>
    (await channel.checkQueue(queueName)).messageCount

  const queueNames = async () =>
    (await getQueues('', virtualHost)).map(({ name }) => name).sort()

  /**
   * Starts a bus and waits for it to handle a message
   */
  const handleOne = async (bus: BusInstance, handled: EventEmitter) => {
    await bus.initialize()
    const received = once(handled, 'handled')
    await bus.start()
    const [id] = (await received) as [string]
    return id
  }

  describe.each<[string, (queueType: RabbitMqQueueType) => Promise<void>]>([
    ['bus.provision()', async queueType => provision(queueType)],
    [
      'withAutoProvision()',
      async queueType => {
        const bus = configureBus(queueType).withAutoProvision().build()
        try {
          await bus.initialize()
        } finally {
          await bus.dispose()
        }
      }
    ]
  ])('when %s finds the queue of a service', (_name, provisionWith) => {
    describe('and 1.x declared it', () => {
      useVirtualHost('classic')
      let error: RabbitMqQueueMismatch

      beforeAll(async () => {
        await channel.assertQueue(QUEUE_NAME, {
          arguments: VERSION_1_ARGUMENTS
        })
        await sendRaw('1', '2')
        error = await provisionWith('quorum').catch(e => e)
      })

      it('should throw an error that says how to keep using it', () => {
        expect(error).toBeInstanceOf(RabbitMqQueueMismatch)
        expect(error).toMatchObject({
          queueName: QUEUE_NAME,
          queueType: 'quorum',
          existingType: 'classic'
        })
        expect(error.help).toContain("queueType: 'classic'")
      })

      it('should not suggest deleting it', () => {
        expect(`${error.message} ${error.help}`).not.toMatch(/delet|remov/i)
      })

      it('should declare nothing, and leave its messages in it', async () => {
        expect(await queueNames()).toEqual([QUEUE_NAME])
        expect(await messageCount()).toEqual(2)
      })
    })

    describe('and 1.x declared it on a virtual host whose queues are quorum queues by default', () => {
      useVirtualHost('quorum')
      const errors: RabbitMqQueueMismatch[] = []

      beforeAll(async () => {
        await channel.assertQueue(QUEUE_NAME, {
          arguments: VERSION_1_ARGUMENTS
        })
        await sendRaw('1')
        errors.push(await provisionWith('quorum').catch(e => e))
        errors.push(await provisionWith('classic').catch(e => e))
      })

      it('should throw an error that says neither type works, and links to the steps for a new queue', () => {
        expect(errors).toHaveLength(2)
        for (const error of errors) {
          expect(error).toBeInstanceOf(RabbitMqQueueMismatch)
          expect(error.existingType).toBeUndefined()
          expect(error.help).not.toContain('queueType:')
          expect(error.help).toContain(
            'https://node-ts.github.io/bus/transports/rabbitmq#'
          )
          expect(`${error.message} ${error.help}`).not.toMatch(/delet|remov/i)
        }
      })

      it('should declare nothing, and leave its messages in it', async () => {
        expect(await queueNames()).toEqual([QUEUE_NAME])
        expect(await messageCount()).toEqual(1)
      })
    })

    describe('and it is a quorum queue, but classic is configured', () => {
      useVirtualHost('classic')
      let error: RabbitMqQueueMismatch

      beforeAll(async () => {
        await provision()
        error = await provisionWith('classic').catch(e => e)
      })

      it('should throw an error that says how to keep using it', () => {
        expect(error).toBeInstanceOf(RabbitMqQueueMismatch)
        expect(error).toMatchObject({
          queueType: 'classic',
          existingType: 'quorum'
        })
        expect(error.help).toContain("queueType: 'quorum'")
      })
    })
  })

  describe('when the connection is lost while it finds out how the queue of a service was declared', () => {
    useVirtualHost('classic')
    let proxy: TcpProxy
    let error: Error

    beforeAll(async () => {
      await channel.assertQueue(QUEUE_NAME, { arguments: VERSION_1_ARGUMENTS })
      proxy = new TcpProxy(connectionString)
      await proxy.listen()
      connectionString = proxy.connectionString
      // Of a check of the connection, the consumer, the declare that's refused, and the one of the other type
      proxy.closeWithReply = { reply: REPLIES.channelOpened, after: 4 }
      error = await provision('quorum').catch(e => e)
    })

    afterAll(async () => proxy.close())

    it('should say that it was lost, not that the queue has other settings', () => {
      expect(proxy.closeWithReply).toBeUndefined()
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(RabbitMqQueueMismatch)
    })
  })

  describe('when a service of 1.x upgrades with classic queues', () => {
    useVirtualHost('classic')
    const handled = new EventEmitter()
    let bus: BusInstance
    let id: string

    beforeAll(async () => {
      await channel.assertQueue(QUEUE_NAME, { arguments: VERSION_1_ARGUMENTS })
      await sendRaw('sent before')
      await provision('classic')
      bus = configureBus('classic', value =>
        handled.emit('handled', value)
      ).build()
      id = await handleOne(bus, handled)
    })

    afterAll(async () => bus.dispose())

    it('should handle the messages that were in its queue', () => {
      expect(id).toEqual('sent before')
    })

    it('should let 1.x start again', async () => {
      await expect(
        channel.assertQueue(QUEUE_NAME, { arguments: VERSION_1_ARGUMENTS })
      ).resolves.toMatchObject({ queue: QUEUE_NAME })
    })
  })

  describe.each<[RabbitMqQueueType | undefined, RabbitMqQueueType, number]>([
    [undefined, 'quorum', 16],
    ['classic', 'classic', 17]
  ])(
    'when a new service is provisioned with a queue type of %s',
    (queueType, declared, count) => {
      // The one that doesn't match, so that a definition without a type shows
      useVirtualHost(declared === 'quorum' ? 'classic' : 'quorum')

      beforeAll(async () => {
        await provision(queueType)
      })

      it(`should only declare ${declared} queues`, async () => {
        const queues = await getQueues('', virtualHost)
        expect(queues).toHaveLength(count)
        expect(new Set(queues.map(({ type }) => type))).toEqual(
          new Set([declared])
        )
      })

      it('should never turn off the delivery limit, which makes RabbitMQ 3.13 drop messages', async () => {
        const queues = await getQueues('', virtualHost)
        for (const { arguments: queueArguments } of queues) {
          expect(queueArguments['x-delivery-limit']).not.toEqual(-1)
        }
      })

      it('should be able to provision it again', async () => {
        await expect(provision(queueType)).resolves.toBeUndefined()
      })
    }
  )

  describe.each<[RabbitMqQueueType]>([['classic'], ['quorum']])(
    'when the dead letter queue is a %s queue already, from another service',
    existingType => {
      useVirtualHost('classic')

      beforeAll(async () => {
        await channel.assertQueue(DEAD_LETTER_QUEUE_NAME, {
          arguments: { 'x-queue-type': existingType }
        })
        channel.sendToQueue(DEAD_LETTER_QUEUE_NAME, Buffer.from('{}'))
        await channel.waitForConfirms()
      })

      it.each<[RabbitMqQueueType]>([['quorum'], ['classic']])(
        'should use it as it is with a queue type of %s',
        async queueType => {
          await channel.deleteQueue(QUEUE_NAME)
          for (const { name } of await getQueues('orders-retry', virtualHost)) {
            await channel.deleteQueue(name)
          }
          await provision(queueType)
          const [deadLetterQueue] = await getQueues(
            DEAD_LETTER_QUEUE_NAME,
            virtualHost
          )
          expect(deadLetterQueue.type).toEqual(existingType)
          expect(await messageCount(DEAD_LETTER_QUEUE_NAME)).toEqual(1)
        }
      )
    }
  )

  describe('when a dead letter is looked at more often than RabbitMQ 4 delivers a message by default', () => {
    useVirtualHost('classic')
    let isFound = true

    /**
     * Receives the dead letter, and closes the channel without settling it. It may take a moment to be back since the last
     * time.
     */
    const look = async () => {
      for (let attempt = 0; attempt < 50; attempt++) {
        const looking = await connection.createChannel()
        const message = await looking.get(DEAD_LETTER_QUEUE_NAME)
        await looking.close()
        if (message) {
          return true
        }
        await sleep(20)
      }
      return false
    }

    beforeAll(async () => {
      await provision()
      channel.sendToQueue(DEAD_LETTER_QUEUE_NAME, Buffer.from('{}'), {
        persistent: true
      })
      await channel.waitForConfirms()
      for (let looks = 0; looks < 25 && isFound; looks++) {
        isFound = await look()
      }
    })

    it('should keep it', () => {
      expect(isFound).toEqual(true)
    })
  })

  describe("when RabbitMQ dead-letters a message for its own delivery limit, because a policy lowers that below the bus' limit", () => {
    useVirtualHost('classic')
    const handled: string[] = []
    const events = new EventEmitter()
    let deadLettered: GetMessage
    let bus: BusInstance

    beforeAll(async () => {
      await setDeliveryLimit(virtualHost, 2)
      await provision()
      await sendRaw('1')
      // Closing a channel abandons the messages it was delivered
      let message: GetMessage | false = false
      while (!message) {
        const abandoning = await connection.createChannel()
        await abandoning.get(QUEUE_NAME)
        await abandoning.close()
        await sleep(20)
        message = await channel.get(DEAD_LETTER_QUEUE_NAME, { noAck: true })
      }
      deadLettered = message

      bus = configureBus('quorum', id => {
        handled.push(id)
        if (handled.length === 1) {
          throw new Error('Fails once after the replay')
        }
        events.emit('handled', id)
      }).build()
      // As a shovel would replay it, with every header
      channel.sendToQueue(QUEUE_NAME, deadLettered.content, {
        ...deadLettered.properties,
        headers: deadLettered.properties.headers
      })
      await handleOne(bus, events)
    })

    afterAll(async () => bus.dispose())

    it('should dead-letter it with what the broker writes', () => {
      expect(deadLettered.properties.messageId).toEqual('1')
      expect(deadLettered.properties.headers).toMatchObject({
        'x-first-death-reason': 'delivery_limit'
      })
    })

    it('should still retry it after it is replayed, though RabbitMQ 3.13 drops a message it takes for a cycle', () => {
      expect(handled).toEqual(['1', '1'])
    })
  })
})
