import { MessageSerializer, TransportMessage } from '@node-ts/bus-core'
import { Message } from '@node-ts/bus-messages'
import { connect, ConsumeMessage, Message as RabbitMqMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqTransport } from './rabbitmq-transport'
import { EventLogger, TestCommand } from './test'

/**
 * Writes and reads messages as plain JSON
 */
const messageSerializer: MessageSerializer = {
  serialize: message => JSON.stringify(message),
  deserialize: body => JSON.parse(body) as Message
}

jest.mock('amqplib', () => ({
  ...jest.requireActual<object>('amqplib'),
  connect: jest.fn()
}))

const refusal = (code: number, reason = `Refused with ${code}`) =>
  Object.assign(new Error(reason), { code })

/**
 * A broker that accepts everything, other than what a test has it refuse
 */
class FakeBroker {
  /**
   * Refuses to check and declare the service queue, as when the node that has it is down
   */
  isQueueMissing = false
  /**
   * Has no service queue until that's declared again, as when the node that had it was removed from the cluster
   */
  isQueueGone = false
  /**
   * What it says when it refuses the service queue
   */
  missingReason: string | undefined
  /**
   * The name of an exchange the user may no longer declare
   */
  forbiddenExchange: string | undefined
  /**
   * Doesn't answer what's published, as when a queue is slow to write it
   */
  isSlowToConfirm = false
  /**
   * Can't be connected to, so no channel can be opened
   */
  isUnreachable = false
  /**
   * What a channel for sends waits for before it's opened, or fails to
   */
  confirmChannelOpening: Promise<void> | undefined
  /**
   * How often the service queue was checked
   */
  queueChecks = 0
  /**
   * How often the service queue was declared, or refused
   */
  queueDeclares = 0
  /**
   * The exchanges bound to the service queue
   */
  readonly bindings = new Set<string>()
  /**
   * The exchange of each message that was sent while it wasn't bound to the service queue. RabbitMQ confirms those, then
   * drops them.
   */
  readonly sentUnbound: string[] = []
  /**
   * How many channels that were consumed on were still open when the connection closed. RabbitMQ never gets the acks that
   * are still buffered for them.
   */
  leftOpen: number | undefined
  /**
   * The exchange or queue of each message that was sent
   */
  readonly sent: string[] = []
  /**
   * How many messages were returned to the service queue
   */
  returned = 0
  readonly connection = Object.assign(new EventEmitter(), {
    close: async () => {
      this.leftOpen ??= this.channels.filter(
        ({ deliver, isClosed }) => deliver && !isClosed
      ).length
    },
    createChannel: async () => this.open(),
    createConfirmChannel: async () => {
      await this.confirmChannelOpening
      return this.open()
    }
  })
  private readonly channels: FakeChannel[] = []

  /**
   * The channel that was last consumed on
   */
  get consuming(): FakeChannel {
    return this.channels.filter(({ deliver }) => deliver).at(-1)!
  }

  /**
   * Loses the connection, and everything that was declared
   */
  async crash(): Promise<void> {
    this.isUnreachable = true
    this.bindings.clear()
    await Promise.all(this.channels.map(async channel => channel.close()))
  }

  private open(): FakeChannel {
    if (this.isUnreachable) {
      throw new Error('Connection lost')
    }
    const channel = new FakeChannel(this)
    this.channels.push(channel)
    return channel
  }
}

class FakeChannel extends EventEmitter {
  deliver: ((message: ConsumeMessage | null) => void) | undefined
  consumerTag: string | undefined
  isClosed = false

  constructor(private readonly broker: FakeBroker) {
    super()
  }

  prefetch = async () => undefined
  cancel = async () => undefined
  ack = () => undefined
  nack = () => {
    this.broker.returned++
  }
  checkExchange = async () => undefined

  assertExchange = async (name: string) => {
    if (name === this.broker.forbiddenExchange) {
      throw refusal(403)
    }
  }

  assertQueue = async (name: string) => {
    if (name === 'orders') {
      this.broker.queueDeclares++
      if (this.broker.isQueueMissing) {
        throw refusal(404, this.broker.missingReason)
      }
      this.broker.isQueueGone = false
    }
  }

  bindQueue = async (queue: string, exchange: string) => {
    if (queue === 'orders') {
      this.broker.bindings.add(exchange)
    }
  }

  checkQueue = async (name: string) => {
    if (name === 'orders') {
      this.broker.queueChecks++
      if (this.broker.isQueueMissing) {
        throw refusal(404, this.broker.missingReason)
      }
      if (this.broker.isQueueGone) {
        throw refusal(404, "NOT_FOUND - no queue 'orders' in vhost '/'")
      }
    }
  }

  consume = async (
    _queue: string,
    deliver: (message: ConsumeMessage | null) => void,
    { consumerTag }: { consumerTag: string }
  ) => {
    this.deliver = deliver
    this.consumerTag = consumerTag
  }

  publish = (
    exchange: string,
    routingKey: string,
    _content: Buffer,
    _options: object,
    confirm: () => void
  ) => {
    this.broker.sent.push(exchange || routingKey)
    if (exchange && !this.broker.bindings.has(exchange)) {
      this.broker.sentUnbound.push(exchange)
    }
    if (!this.broker.isSlowToConfirm) {
      setImmediate(confirm)
    }
  }

  close = async () => {
    if (!this.isClosed) {
      this.isClosed = true
      this.emit('close')
    }
  }
}

/**
 * Lets everything that isn't waiting on a timer finish
 */
const settle = async () => {
  for (let i = 0; i < 30; i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

const isPending = async (promise: Promise<unknown>): Promise<boolean> => {
  await settle()
  const pending = Symbol('pending')
  return (await Promise.race([promise, Promise.resolve(pending)])) === pending
}

// These depend on how long the transport waits, or on the exact order of what the broker does
describe('RabbitMqTransport', () => {
  let broker: FakeBroker
  let logger: EventLogger
  let sut: RabbitMqTransport

  const start = async ({
    autoProvision = false,
    connectionRecovery
  }: {
    autoProvision?: boolean
    connectionRecovery?: RabbitMqConnectionRecoveryConfiguration
  } = {}) => {
    broker = new FakeBroker()
    logger = new EventLogger()
    jest.mocked(connect).mockResolvedValue(broker.connection as any)
    sut = new RabbitMqTransport({
      queueName: 'orders',
      deadLetterQueueName: 'dead-letter',
      connectionString: 'amqp://guest:guest@0.0.0.0',
      connectionRecovery
    })
    sut.prepare({
      loggerFactory: () => logger,
      messageSerializer
    })
    await sut.connect({ concurrency: 1 })
    if (autoProvision) {
      await sut.provision({
        handledMessageNames: [TestCommand.NAME],
        topicIdentifiers: [],
        sendOnly: false,
        messageNames: [],
        sendsAnyMessage: false,
        dryRun: false
      })
    }
    await sut.start()
  }

  const deliver = () =>
    broker.consuming.deliver!({
      content: Buffer.from('{}'),
      fields: { consumerTag: broker.consuming.consumerTag },
      properties: { headers: {}, messageId: 'received' }
    } as any as ConsumeMessage)

  const receive = async (): Promise<TransportMessage<RabbitMqMessage>> => {
    deliver()
    return (await sut.readNextMessage())!
  }

  const loseQueue = async () => {
    broker.isQueueMissing = true
    broker.consuming.deliver!(null)
    await settle()
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] })
  })

  afterEach(async () => {
    const disconnected = sut.dispose()
    await jest.advanceTimersByTimeAsync(10_000)
    await disconnected
    jest.useRealTimers()
  })

  describe('when a retry waits for a missing queue', () => {
    let returned: Promise<void>

    beforeEach(async () => {
      await start({ autoProvision: true })
      const message = await receive()
      await loseQueue()
      returned = sut.returnMessage(message, 1)
    })

    it('should give it up once the channel of its message is lost, since the broker delivers that again', async () => {
      expect(await isPending(returned)).toEqual(true)
      await broker.consuming.close()
      expect(await isPending(returned)).toEqual(false)
      expect(broker.sent).toEqual([])
    })
  })

  describe('when its queue goes missing after it was stopped and started again', () => {
    let returned: Promise<void>

    beforeEach(async () => {
      await start({ autoProvision: true })
      await sut.stop()
      await sut.start()
      const message = await receive()
      await loseQueue()
      returned = sut.returnMessage(message, 1)
    })

    it('should hold a retry, which would be dropped on its way back to the queue', async () => {
      expect(await isPending(returned)).toEqual(true)
      expect(broker.sent).toEqual([])
    })
  })

  describe('when RabbitMQ is slow to confirm a retry after the transport was stopped and started again', () => {
    let returned: Promise<void>

    beforeEach(async () => {
      await start()
      await sut.stop()
      await sut.start()
      const message = await receive()
      broker.isSlowToConfirm = true
      returned = sut.returnMessage(message, 1)
      returned.catch(() => undefined)
      await jest.advanceTimersByTimeAsync(60_000)
    })

    it('should wait for as long as it takes', async () => {
      expect(broker.sent).toHaveLength(1)
      expect(await isPending(returned)).toEqual(true)
    })
  })

  describe.each([
    ['without provisioning at startup', false],
    ['when it provisions at startup', true]
  ])(
    'when it stops with a message that was not read, %s',
    (_name, autoProvision) => {
      const loseQueueUnread = async (missingReason: string) => {
        await start({ autoProvision })
        broker.missingReason = missingReason
        deliver()
        await loseQueue()
      }

      const stopUnread = async () => {
        const stopping = sut.stop()
        await jest.advanceTimersByTimeAsync(10_000)
        await stopping
        await settle()
      }

      // The answers of RabbitMQ 3.13 and 4.3. A test can't stop a node of the broker that CI runs.
      it.each([
        "NOT_FOUND - queue 'orders' in vhost '/' process is stopped by supervisor",
        "NOT_FOUND - failed to perform operation on queue 'orders' in vhost '/' due to timeout",
        "NOT_FOUND - home node 'rabbit@b' of durable queue 'orders' in vhost '/' is down or inaccessible"
      ])(
        'should leave it to its queue, which has it once its node is back: %s',
        async reason => {
          await loseQueueUnread(reason)
          await stopUnread()
          expect(broker.sent).toEqual([])
          expect(broker.returned).toEqual(1)
        }
      )

      it.each([
        "NOT_FOUND - no queue 'orders' in vhost '/'",
        "NOT_FOUND - queue 'dead-letter' in vhost '/' process is stopped by supervisor"
      ])(
        'should dead-letter it, as its queue may have been deleted: %s',
        async reason => {
          await loseQueueUnread(reason)
          await stopUnread()
          expect(broker.sent).toEqual(['dead-letter'])
          expect(broker.returned).toEqual(0)
        }
      )

      const isDown =
        "NOT_FOUND - queue 'orders' in vhost '/' process is stopped by supervisor"

      it('should copy it when the node of its queue is down, and then removed from the cluster', async () => {
        await loseQueueUnread(isDown)
        broker.isQueueMissing = false
        broker.isQueueGone = true
        await jest.advanceTimersByTimeAsync(60_000)
        await stopUnread()
        expect(broker.sent).toEqual([
          autoProvision ? 'orders-retry-1ms' : 'dead-letter'
        ])
        expect(broker.returned).toEqual(0)
      })

      it('should copy it when its queue goes missing after the node of an earlier one was down', async () => {
        await loseQueueUnread(isDown)
        await stopUnread()
        broker.returned = 0
        broker.isQueueMissing = false
        await sut.start()
        deliver()
        broker.isQueueMissing = true
        broker.consuming.deliver!(null)
        // Before the broker says why
        await stopUnread()
        expect(broker.sent).toEqual(['dead-letter'])
        expect(broker.returned).toEqual(0)
      })

      it('should leave it to its queue once the node of that is back', async () => {
        await loseQueueUnread(isDown)
        broker.isQueueMissing = false
        await jest.advanceTimersByTimeAsync(60_000)
        await stopUnread()
        expect(broker.sent).toEqual([])
        expect(broker.returned).toEqual(1)
      })
    }
  )

  describe('when it disconnects while it waits to try a missing queue again', () => {
    beforeEach(async () => {
      await start({ connectionRecovery: { initialDelay: 60_000 } })
      await loseQueue()
      await sut.stop()
      await sut.dispose()
    })

    it('should leave no timer that keeps the process running', () => {
      expect(jest.getTimerCount()).toEqual(0)
    })
  })

  describe('when the connection returns after the queue has been missing for a while', () => {
    beforeEach(async () => {
      await start({
        connectionRecovery: { initialDelay: 100, factor: 2, maxDelay: 60_000 }
      })
      await loseQueue()
      // The next attempt is seconds away by now
      await jest.advanceTimersByTimeAsync(7_000)
      broker.queueChecks = 0
      broker.connection.emit('connect')
      await settle()
    })

    it('should try again straight away, then after the first delay', async () => {
      expect(broker.queueChecks).toEqual(1)
      await jest.advanceTimersByTimeAsync(100)
      expect(broker.queueChecks).toEqual(2)
    })
  })

  describe('when a bus that provisions at startup waits for a missing queue', () => {
    beforeEach(async () => {
      await start({
        autoProvision: true,
        connectionRecovery: { initialDelay: 100, factor: 1 }
      })
      await loseQueue()
      broker.queueDeclares = 0
      await jest.advanceTimersByTimeAsync(1_000)
    })

    it('should declare it once for each attempt', () => {
      expect(broker.queueDeclares).toEqual(10)
    })
  })

  describe('when it disconnects while a message received before the consumer was replaced is being handled', () => {
    beforeEach(async () => {
      await start()
      await receive()
      await loseQueue()
      broker.isQueueMissing = false
      await jest.advanceTimersByTimeAsync(1_000)
      await sut.stop()
      await sut.dispose()
    })

    it('should close the replaced channel first, so RabbitMQ gets the acks made on it', () => {
      expect(broker.leftOpen).toEqual(0)
    })
  })

  describe('when the topology is refused as a channel for sends is opened, then accepted, then lost with the connection', () => {
    let sent: Promise<void>

    beforeEach(async () => {
      await start({
        autoProvision: true,
        connectionRecovery: { initialDelay: 100, factor: 1 }
      })
      broker.isQueueMissing = true
      let openChannel: () => void = () => undefined
      // Straight after the refusal is logged, the channel is opened again without the topology
      logger.once('logged', () => {
        broker.confirmChannelOpening = new Promise(
          resolve => (openChannel = resolve)
        )
      })
      sent = sut.send(new TestCommand('waiting'))
      await settle()
      broker.isQueueMissing = false
      await jest.advanceTimersByTimeAsync(100)
      await broker.crash()
      openChannel()
      await settle()
      broker.isUnreachable = false
      broker.connection.emit('connect')
      await settle()
    })

    it('should declare it again before sending, or the message would be dropped', async () => {
      await sent
      expect(broker.sent).toEqual([TestCommand.NAME])
      expect(broker.sentUnbound).toEqual([])
    })
  })

  describe('when the connection is given up on while the queue is missing', () => {
    beforeEach(async () => {
      await start({ connectionRecovery: { maxDelay: 200 } })
      await loseQueue()
      broker.connection.emit('reconnect-failed', new Error('Unreachable'))
      await settle()
      broker.queueChecks = 0
      await jest.advanceTimersByTimeAsync(5_000)
    })

    it('should stop trying to consume', () => {
      expect(broker.queueChecks).toEqual(0)
    })
  })

  describe('when the queue goes missing twice within a minute', () => {
    beforeEach(async () => {
      await start()
      for (let outage = 0; outage < 2; outage++) {
        await loseQueue()
        broker.isQueueMissing = false
        await jest.advanceTimersByTimeAsync(1_000)
        await settle()
      }
    })

    it('should log an error for each', () => {
      expect(
        logger.errors.filter(({ message }) =>
          message.includes('no messages are being received')
        )
      ).toHaveLength(2)
    })
  })

  describe('when it may no longer declare an exchange that exists', () => {
    beforeEach(async () => {
      await start({ autoProvision: true })
      broker.forbiddenExchange = 'invoice-paid'
      await sut.send({ $name: 'invoice-paid', $version: 0 } as TestCommand)
    })

    it('should send to it', () => {
      expect(broker.sent).toEqual(['invoice-paid'])
    })
  })
})
