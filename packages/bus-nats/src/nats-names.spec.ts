import { InvalidNatsName } from './error'
import { covers, NatsNames } from './nats-names'

describe('NatsNames', () => {
  describe('when creating the names of a queue', () => {
    it('should use it in the streams, subjects and consumers', () => {
      expect(new NatsNames('orders', 'bus')).toMatchObject({
        messagesStream: 'bus-messages',
        anyMessageSubject: 'bus.message.*',
        queueStream: 'bus-queue~orders',
        queueSubject: 'bus.queue.orders',
        anyRetrySubject: 'bus.retry.orders.*',
        deadLetterStream: 'bus-dead-letters',
        deadLetterSubject: 'bus.dead-letter.orders',
        consumer: 'orders',
        topicConsumer: 'bus~orders'
      })
    })

    it.each([
      ['a.b', 'a=2Eb'],
      ['a*>b', 'a=2A=3Eb'],
      ['@scope/name', '@scope=2Fname'],
      ['a\\b', 'a=5Cb'],
      ['with space', 'with=20space'],
      ['100%', '100=25'],
      ['a=b', 'a=3Db'],
      ['café', 'caf=C3=A9'],
      ['line\nbreak', 'line=0Abreak']
    ])('should encode what NATS reserves in %j', (name, encoded) => {
      expect(new NatsNames(name, 'bus').queue).toEqual(encoded)
    })

    it('should not give two queues the same name', () => {
      expect(new NatsNames('a.b', 'bus').queueStream).not.toEqual(
        new NatsNames('a=2Eb', 'bus').queueStream
      )
    })

    it.each([
      ['staging', 'eu-orders', 'staging-eu', 'orders'],
      ['a', 'b-queue-c', 'a-queue-b', 'c'],
      ['a', 'z-messages', 'a-queue-z', 'q'],
      ['a', 'b~c', 'a~b', 'c'],
      ['a', '~b', 'a~', 'b'],
      ['a', '=7Eb', 'a~', 'b'],
      ['a.b', 'c', 'a', 'b.c']
    ])(
      'should give nothing of %j with %j the name of anything of %j with %j',
      (prefix, queue, otherPrefix, otherQueue) => {
        // Its queue and consumer alone are only used in streams of the prefix
        const namesOf = ({
          queue: _queue,
          consumer: _consumer,
          ...names
        }: NatsNames) => Object.values(names)
        const names = namesOf(new NatsNames(queue, prefix))
        const others = namesOf(new NatsNames(otherQueue, otherPrefix))
        expect(names.filter(name => others.includes(name))).toEqual([])
      }
    )

    it('should not name a consumer in a stream of others as one that another queue has in its own', () => {
      expect(new NatsNames('orders', 'staging').topicConsumer).not.toEqual(
        new NatsNames('staging~orders', 'bus').consumer
      )
    })

    it.each([
      ['a queue with half of a surrogate pair', '\ud800', 'bus'],
      ['a prefix with half of a surrogate pair', 'orders', '\udc00'],
      ['an empty queue', '', 'bus'],
      ['an empty prefix', 'orders', ''],
      ['a queue that is too long', 'x'.repeat(250), 'bus'],
      ['a queue that is too long once encoded', '.'.repeat(90), 'bus'],
      ['a prefix that is too long', 'orders', 'x'.repeat(255)]
    ])('should refuse %s', (_, queueName, prefix) => {
      expect(() => new NatsNames(queueName, prefix)).toThrow(InvalidNatsName)
    })
  })

  describe('when a prefix is as long as the dead letter stream allows', () => {
    it('should accept it', () => {
      expect(
        new NatsNames('orders', 'x'.repeat(242)).deadLetterStream
      ).toHaveLength(255)
    })

    it.each(['x'.repeat(243), 'x'.repeat(247), `${'x'.repeat(240)}.`])(
      'should refuse one that is longer: %j',
      prefix => {
        expect(() => new NatsNames('orders', prefix)).toThrow(
          expect.objectContaining({ kind: 'prefix', maxLength: 242 })
        )
      }
    )
  })

  describe('when working out the subject of a message', () => {
    const sut = new NatsNames('orders', 'bus')

    it('should keep the slashes of its name, and encode its dots', () => {
      expect(sut.messageSubject('@shop/orders/order.placed')).toEqual(
        'bus.message.@shop/orders/order=2Eplaced'
      )
    })

    it.each(['', 'x'.repeat(256)])('should refuse %j', name => {
      expect(() => sut.messageSubject(name)).toThrow(InvalidNatsName)
    })
  })

  describe('when working out the subject of a return address', () => {
    const sut = new NatsNames('orders', 'bus')

    it.each(['billing', 'a.b', '@scope/name'])(
      'should be the one that the queue %j receives from',
      address => {
        expect(sut.addressSubject(address)).toEqual(
          new NatsNames(address, 'bus').queueSubject
        )
      }
    )

    it('should not let an address match other queues', () => {
      expect(sut.addressSubject('*')).toEqual('bus.queue.=2A')
    })

    it.each(['', 'x'.repeat(300)])(
      'should have none for one that no queue can have',
      address => {
        expect(sut.addressSubject(address)).toBeUndefined()
      }
    )
  })

  describe('when finding the queue of a dead letter', () => {
    const sut = new NatsNames('orders', 'bus')

    it.each(['orders', 'a.b', '@scope/name', '100%', 'café'])(
      'should read %j back',
      name => {
        expect(
          sut.queueNameOf(new NatsNames(name, 'bus').deadLetterSubject)
        ).toEqual(name)
      }
    )

    it('should use what is there if it is not encoded', () => {
      expect(sut.queueNameOf('bus.dead-letter.100%')).toEqual('100%')
    })
  })
})

describe('covers', () => {
  it.each([
    ['a.b', 'a.b', true],
    ['a.*', 'a.b', true],
    ['a.*', 'a.b.c', false],
    ['a.>', 'a.b.c', true],
    ['a.>', 'a', false],
    ['>', 'a', true],
    ['a.b', 'a.*', false],
    ['a.*', 'a.*', true],
    ['a.*', 'a.>', false],
    ['a.>', 'a.*', true],
    ['a.>', 'a.>', true],
    ['a.b.c', 'a.b', false]
  ])('should say of %s and %s: %s', (pattern, subject, expected) => {
    expect(covers(pattern, subject)).toEqual(expected)
  })
})
