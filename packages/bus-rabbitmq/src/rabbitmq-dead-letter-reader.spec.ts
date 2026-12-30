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

/**
 * A channel to a queue with one dead letter
 */
class FakeChannel extends EventEmitter {
  readonly acked: ConsumeMessage[] = []
  readonly connection = { serverProperties: { version: '4.3.1' } }
  onMessage: OnMessage = () => undefined

  async checkQueue() {
    return { messageCount: 1, consumerCount: 0 }
  }

  async consume(_queue: string, onMessage: OnMessage) {
    this.onMessage = onMessage
    onMessage({
      content: Buffer.from('{}'),
      fields: { deliveryTag: 1 },
      properties: { headers: {}, messageId: 'message-1' }
    } as unknown as ConsumeMessage)
  }

  ack(message: ConsumeMessage) {
    this.acked.push(message)
  }

  nack() {}
  async prefetch() {}
  async cancel() {}
  async close() {}
}

describe('RabbitMqDeadLetterReader', () => {
  describe('when RabbitMQ cancels the consumer before the copy of a dead letter is written', () => {
    let channel: FakeChannel
    let publisher: IMock<RabbitMqPublisher>
    let isWritten: boolean
    let error: unknown

    beforeAll(async () => {
      channel = new FakeChannel()
      const connection = Mock.ofType<RabbitMqConnection>()
      connection
        .setup(async c => c.openCheckChannel())
        .returns(async () => channel as unknown as Channel)
      publisher = Mock.ofType<RabbitMqPublisher>()
      publisher
        .setup(async p => p.publishCopy(It.isAny(), It.isAny()))
        .returns(async (_copy, isNeeded) => {
          channel.onMessage(null)
          isWritten = isNeeded!()
          // It resolves whether it wrote the copy or not
        })
      const sut = new RabbitMqDeadLetterReader(
        {
          queueName: 'service',
          deadLetterQueueName: 'dead-letter'
        } as RabbitMqTopologyDefinition,
        connection.object,
        publisher.object,
        () => undefined,
        { stopTimeoutMs: 100, replayTimeoutMs: 1_000 } as RabbitMqLimits
      )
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
})
