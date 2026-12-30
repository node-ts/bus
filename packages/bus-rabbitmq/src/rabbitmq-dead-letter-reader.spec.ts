import { Channel, ConsumeMessage } from 'amqplib'
import { EventEmitter } from 'node:events'
import { IMock, It, Mock, Times } from 'typemoq'
import { RabbitMqDeadLettersInterrupted } from './error'
import { RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqDeadLetterReader } from './rabbitmq-dead-letter-reader'
import { RabbitMqLimits } from './rabbitmq-limits'
import { RabbitMqPublisher } from './rabbitmq-publisher'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'

type OnMessage = (message: ConsumeMessage | null) => void

const MEGABYTE = 1024 * 1024

/**
 * A channel to a queue with a number of dead letters, for one look
 */
class FakeChannel extends EventEmitter {
  readonly acked: ConsumeMessage[] = []
  readonly prefetched: number[] = []
  readonly connection = { serverProperties: { version: '4.3.1' } }
  /**
   * Whether the node that the connection is to can't reach the leader of the queue
   */
  isLeaderLost = false
  onMessage: OnMessage = () => undefined
  private sent = 0
  private consumers = 0

  /**
   * @param stored how many it sends
   * @param counted how many it says there are before it sent any
   * @param content the content of each
   */
  constructor(
    private readonly stored = 1,
    private readonly counted = stored,
    private readonly content = Buffer.from('{}')
  ) {
    super()
  }

  async checkQueue() {
    return {
      messageCount: this.sent ? this.stored - this.sent : this.counted,
      consumerCount: this.isLeaderLost ? 0 : this.consumers
    }
  }

  async consume(_queue: string, onMessage: OnMessage) {
    this.onMessage = onMessage
    this.consumers++
    const count = Math.min(this.prefetched.at(-1)!, this.stored - this.sent)
    for (let i = 0; i < count; i++) {
      onMessage({
        content: this.content,
        fields: { deliveryTag: ++this.sent },
        properties: { headers: {}, messageId: 'message-1' }
      } as unknown as ConsumeMessage)
    }
  }

  ack(message: ConsumeMessage) {
    this.acked.push(message)
  }

  async prefetch(count: number) {
    this.prefetched.push(count)
  }

  async close() {
    this.sent = 0
    this.consumers = 0
  }

  nack() {}
  async cancel() {}
}

const createReader = (channel: FakeChannel, publisher?: RabbitMqPublisher) => {
  const connection = Mock.ofType<RabbitMqConnection>()
  connection
    .setup(async c => c.openCheckChannel())
    .returns(async () => channel as unknown as Channel)
  return new RabbitMqDeadLetterReader(
    {
      queueName: 'service',
      deadLetterQueueName: 'dead-letter'
    } as RabbitMqTopologyDefinition,
    () => connection.object,
    () => publisher!,
    () => undefined,
    { stopTimeoutMs: 100, replayTimeoutMs: 1_000 } as RabbitMqLimits
  )
}

describe('RabbitMqDeadLetterReader', () => {
  describe('when RabbitMQ cancels the consumer before the copy of a dead letter is written', () => {
    let channel: FakeChannel
    let publisher: IMock<RabbitMqPublisher>
    let isWritten: boolean
    let error: unknown

    beforeAll(async () => {
      channel = new FakeChannel()
      publisher = Mock.ofType<RabbitMqPublisher>()
      publisher
        .setup(async p => p.publishCopy(It.isAny(), It.isAny()))
        .returns(async (_copy, isNeeded) => {
          channel.onMessage(null)
          isWritten = isNeeded!()
          // It resolves whether it wrote the copy or not
        })
      const sut = createReader(channel, publisher.object)
      for await (const deadLetter of sut.read({})) {
        error = await sut.replay(deadLetter).catch((thrown: unknown) => thrown)
        break
      }
    })

    it('should not delete the dead letter, which was never copied', () => {
      publisher.verify(
        async p => p.publishCopy(It.isAny(), It.isAny()),
        Times.once()
      )
      expect(isWritten).toEqual(false)
      expect(channel.acked).toEqual([])
    })

    it('should fail', () => {
      expect(error).toBeInstanceOf(RabbitMqDeadLettersInterrupted)
    })
  })

  describe('when the leader of the queue is lost before it has the ack', () => {
    it.each(['replay', 'remove'] as const)(
      'should not say that the %s is done',
      async action => {
        const channel = new FakeChannel()
        const sut = createReader(
          channel,
          Mock.ofType<RabbitMqPublisher>().object
        )
        let error: unknown
        for await (const deadLetter of sut.read({})) {
          channel.isLeaderLost = true
          error = await sut[action](deadLetter).catch(
            (thrown: unknown) => thrown
          )
          break
        }
        expect(error).toBeInstanceOf(RabbitMqDeadLettersInterrupted)
        expect(error).toMatchObject({ isDeadLetterUnchanged: false })
      }
    )
  })

  describe('when the messages are large', () => {
    it('should only take as many at once as fit in memory', async () => {
      const channel = new FakeChannel(30, 30, Buffer.alloc(8 * MEGABYTE))
      let count = 0
      for await (const _ of createReader(channel).read({})) {
        count++
      }
      expect(count).toEqual(30)
      // The last is to know the type of the queue
      expect(channel.prefetched).toEqual([10, 4, 4, 4, 4, 4, 1])
    })
  })

  describe('when somebody took some since they were counted', () => {
    it('should say that it did not see all', async () => {
      const incomplete: string[] = []
      let count = 0
      const sut = createReader(new FakeChannel(2, 3))
      for await (const _ of sut.read({
        onIncomplete: () => incomplete.push('incomplete')
      })) {
        count++
      }
      expect(count).toEqual(2)
      expect(incomplete).not.toEqual([])
    })
  })
})
