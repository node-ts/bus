import {
  CoreDependencies,
  TransportMessage,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { connect, ConsumeMessage, Message as RabbitMqMessage } from 'amqplib'
import { EventEmitter } from 'events'
import { RabbitMqConnectionRecoveryConfiguration } from './rabbitmq-connection-recovery-configuration'
import { RabbitMqTransport } from './rabbitmq-transport'
import { EventLogger, TestCommand } from './test'

jest.mock('amqplib', () => ({
  ...jest.requireActual<object>('amqplib'),
  connect: jest.fn()
}))

const refusal = (code: number) =>
  Object.assign(new Error(`Refused with ${code}`), { code })

/**
 * A broker that accepts everything, other than what a test has it refuse
 */
class FakeBroker {
  /**
   * Refuses to check and declare the service queue, as when the node that has it is down
   */
  isQueueMissing = false
  /**
   * The name of an exchange the user may no longer declare
   */
  forbiddenExchange: string | undefined
  /**
   * How often the service queue was checked
   */
  queueChecks = 0
  /**
   * The exchange or queue of each message that was sent
   */
  readonly sent: string[] = []
  readonly connection = Object.assign(new EventEmitter(), {
    close: async () => undefined,
    createChannel: async () => this.open(),
    createConfirmChannel: async () => this.open()
  })
  private readonly channels: FakeChannel[] = []

  /**
   * The channel that was last consumed on
   */
  get consuming(): FakeChannel {
    return this.channels.filter(({ deliver }) => deliver).at(-1)!
  }

  private open(): FakeChannel {
    const channel = new FakeChannel(this)
    this.channels.push(channel)
    return channel
  }
}

class FakeChannel extends EventEmitter {
  deliver: ((message: ConsumeMessage | null) => void) | undefined
  private isClosed = false

  constructor(private readonly broker: FakeBroker) {
    super()
  }

  prefetch = async () => undefined
  bindQueue = async () => undefined
  cancel = async () => undefined
  ack = () => undefined
  nack = () => undefined
  checkExchange = async () => undefined

  assertExchange = async (name: string) => {
    if (name === this.broker.forbiddenExchange) {
      throw refusal(403)
    }
  }

  assertQueue = async (name: string) => {
    if (this.broker.isQueueMissing && name === 'orders') {
      throw refusal(404)
    }
  }

  checkQueue = async (name: string) => {
    if (name === 'orders') {
      this.broker.queueChecks++
      if (this.broker.isQueueMissing) {
        throw refusal(404)
      }
    }
  }

  consume = async (
    _queue: string,
    deliver: (message: ConsumeMessage | null) => void
  ) => {
    this.deliver = deliver
  }

  publish = (
    exchange: string,
    routingKey: string,
    _content: Buffer,
    _options: object,
    confirm: () => void
  ) => {
    this.broker.sent.push(exchange || routingKey)
    setImmediate(confirm)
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
      connectionString: 'amqp://guest:guest@0.0.0.0',
      connectionRecovery
    })
    sut.prepare({
      loggerFactory: () => logger,
      messageSerializer: { serialize: () => '{}', deserialize: () => ({}) }
    } as any as CoreDependencies)
    await sut.connect({ concurrency: 1 })
    if (autoProvision) {
      await sut.provision({
        handlerRegistry: {
          getMessageNames: () => [TestCommand.NAME],
          getExternallyManagedTopicIdentifiers: () => []
        } as any as TransportProvisionOptions['handlerRegistry'],
        sendOnly: false,
        messageNames: [],
        sendsAnyMessage: false,
        dryRun: false
      })
    }
    await sut.start()
  }

  const receive = async (): Promise<TransportMessage<RabbitMqMessage>> => {
    broker.consuming.deliver!({
      content: Buffer.from('{}'),
      fields: {},
      properties: { headers: {}, messageId: 'received' }
    } as any as ConsumeMessage)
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
    const disconnected = sut.disconnect()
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
