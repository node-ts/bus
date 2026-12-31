import { GooglePubSubTopicNameInvalid } from './error'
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
    ['@node-ts/bus-test/test-command', 'node-ts-bus-test-test-command'],
    ['orders.order-placed', 'orders-order-placed'],
    ['1st-order', 'x-1st-order'],
    ['google/order', 'x-google-order'],
    ['ab', 'x-ab']
  ])('should resolve %s to %s', (messageName, topicName) => {
    expect(resolveTopicName(messageName)).toEqual(topicName)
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
      expect(
        createNames('billing').externalTopicOf(topic('a', 'other'))
      ).toEqual(topic('a', 'other'))
      expect(createNames('billing').externalTopicOf('a')).toEqual(topic('a'))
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
