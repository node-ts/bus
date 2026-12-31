import { readDelivery } from './nats-delivery'

describe('readDelivery', () => {
  const expected = {
    stream: 'bus-messages',
    consumer: 'orders',
    deliveryCount: 2,
    sequence: '41',
    storedAt: '1767139200123456789'
  }

  it.each([
    [
      'NATS until 2.15',
      '$JS.ACK.bus-messages.orders.2.41.7.1767139200123456789.3'
    ],
    [
      'NATS 2.16, without a domain',
      '$JS.ACK._.ACCOUNT.bus-messages.orders.2.41.7.1767139200123456789.3'
    ],
    [
      'NATS 2.16, with a domain and a token at the end',
      '$JS.ACK.hub.ACCOUNT.bus-messages.orders.2.41.7.1767139200123456789.3.x7Gh'
    ]
  ])('should read the subject of %s', (_, subject) => {
    expect(readDelivery(subject)).toEqual(expected)
  })

  it.each([
    undefined,
    '',
    '_INBOX.a.b',
    '$JS.ACK.a.b.c',
    'a.b.c.d.e.f.g.h.i.j'
  ])('should not take %j for a delivery', subject => {
    expect(readDelivery(subject)).toBeUndefined()
  })
})
