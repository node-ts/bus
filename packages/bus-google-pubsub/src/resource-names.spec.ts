import {
  GooglePubSubTopicIdentifierInvalid,
  GooglePubSubTopicNameInvalid
} from './error'
import {
  isQueueAddress,
  resolveTopicName,
  ResourceNames
} from './resource-names'

const createNames = (
  queueName: string,
  resolveName: (messageName: string) => string = resolveTopicName
) => new ResourceNames(queueName, 'dead-letter', resolveName, () => 'shop')

describe('resolveTopicName', () => {
  it.each([
    ['@node-ts/bus-test/test-command', /^node-ts\.bus-test\.test-command$/],
    ['order_placed-2', /^order_placed-2$/],
    ['orders.order-placed', /^orders-order-placed-[\da-f]{8}$/],
    ['orders/order-placed', /^orders-order-placed-[\da-f]{8}$/],
    ['1st-order', /^x-1st-order-[\da-f]{8}$/],
    ['@google/order', /^x-google-order-[\da-f]{8}$/],
    ['@orders/queue', /^orders-queue-[\da-f]{8}$/],
    ['@orders/dlq', /^orders-dlq-[\da-f]{8}$/],
    ['ab', /^ab-[\da-f]{8}$/]
  ])('should resolve %s to a name like %s', (messageName, topicName) => {
    expect(resolveTopicName(messageName)).toMatch(topicName)
  })

  it('should give no two messages the same topic', () => {
    const names = [
      '@acme/orders/placed',
      '@acme/orders-placed',
      '@acme-orders/placed',
      '@acme.orders/placed',
      'acme/orders/placed',
      'acme.orders.placed',
      'acme-orders-placed',
      '@acme-orders-placed',
      'acme orders placed'
    ].map(resolveTopicName)
    expect(new Set(names).size).toEqual(names.length)
  })

  it('should shorten a name, and keep it apart from one with the same start', () => {
    const [first, second] = ['a', 'b'].map(end =>
      resolveTopicName(`${'x'.repeat(300)}${end}`)
    )
    expect(first).toHaveLength(255)
    expect(first).not.toEqual(second)
  })
})

describe('ResourceNames', () => {
  const topic = (name: string, project = 'shop') =>
    `projects/${project}/topics/${name}`

  describe('when a topic is named', () => {
    it.each(['a', 'goog-orders', 'orders.queue', 'orders.dlq', 'a/b', ''])(
      'should refuse %j from a function of the application',
      name => {
        expect(() =>
          createNames('billing', () => name).topicOf('order')
        ).toThrow(GooglePubSubTopicNameInvalid)
      }
    )

    it('should accept the path of an external topic in another project', () => {
      const sut = createNames('billing')
      expect(sut.externalTopicOf(topic('uploads', 'other'))).toEqual(
        topic('uploads', 'other')
      )
      expect(sut.externalTopicOf('uploads')).toEqual(topic('uploads'))
    })

    it.each([
      'acme/orders',
      'projects/x/topics/',
      'projects/x/topics/a/b',
      'projects/x/subscriptions/uploads',
      '@acme/orders/placed',
      ''
    ])('should refuse %j as an external topic', identifier => {
      expect(() => createNames('billing').externalTopicOf(identifier)).toThrow(
        GooglePubSubTopicIdentifierInvalid
      )
    })

    it('should find messages that a function of the application gives the same topic', () => {
      const sut = createNames('billing', name => name.split('/').pop()!)
      const names = ['@a/orders/placed', '@a/parcels/placed', '@a/parcels/sent']
      names.forEach(name => sut.topicOf(name))
      expect(sut.sharedTopics()).toEqual([
        { topic: topic('placed'), messageNames: names.slice(0, 2) }
      ])
    })
  })

  describe('when names of queues only differ in what a name leaves out', () => {
    it('should give each queue topics and subscriptions of its own', () => {
      const queues = ['orders-eu', 'orders.eu', 'orders/eu', '@orders-eu'].map(
        name => createNames(name)
      )
      const deadLetterQueues = ['orders-eu', 'orders.eu'].map(
        name =>
          new ResourceNames('billing', name, resolveTopicName, () => 'shop')
      )
      expect(queues[0].queueTopic).toEqual(topic('orders-eu.queue'))
      for (const names of [
        queues.map(({ queueTopic }) => queueTopic),
        queues.map(({ subscriptionPrefix }) => subscriptionPrefix),
        deadLetterQueues.map(({ deadLetterTopic }) => deadLetterTopic)
      ]) {
        expect(new Set(names).size).toEqual(names.length)
      }
    })
  })

  describe('when a subscription is named', () => {
    const sut = createNames('billing')

    it('should begin with the queue, then name the topic', () => {
      expect(sut.subscriptionTo(topic('order-placed'))).toEqual(
        'projects/shop/subscriptions/billing.from.order-placed'
      )
    })

    it('should keep topics apart that only differ in what a name leaves out', () => {
      const names = [
        topic('order-placed'),
        topic('order.placed'),
        topic('order+placed'),
        topic('order-placed', 'other')
      ].map(each => sut.subscriptionTo(each))
      expect(new Set(names).size).toEqual(names.length)
    })

    it('should fit however long the names are', () => {
      const name = createNames('q'.repeat(300)).subscriptionTo(
        topic('t'.repeat(255))
      )
      expect(name.split('/').pop()!.length).toBeLessThanOrEqual(255)
    })

    it('should not start like those of a service whose name begins the same', () => {
      expect(
        createNames('billing-eu')
          .subscriptionTo(topic('a'))
          .startsWith(sut.subscriptionPrefix)
      ).toBe(false)
    })
  })

  describe('when the queue of a subscription is looked up', () => {
    it.each([
      ['billing.queue', 'billing'],
      ['billing.from.order-placed', 'billing'],
      ['billing.dlq', undefined],
      ['by-hand', undefined]
    ])('should find that %s belongs to %s', (subscription, queue) => {
      expect(ResourceNames.queueOf(subscription)).toEqual(queue)
    })
  })
})

describe('isQueueAddress', () => {
  it('should accept the topic of a queue in any project', () => {
    expect(isQueueAddress(createNames('@shop/billing').queueTopic)).toBe(true)
    expect(isQueueAddress('projects/example.com:shop/topics/a-b.queue')).toBe(
      true
    )
  })

  it.each([
    'billing',
    'projects/shop/topics/order-placed',
    'projects/shop/topics/dead-letter.dlq',
    'projects/shop/subscriptions/billing.queue',
    'projects/shop/topics/a/b.queue',
    'projects/shop/topics/billing.queue\n',
    '',
    undefined
  ])('should refuse %j', address => {
    expect(isQueueAddress(address)).toBe(false)
  })
})
