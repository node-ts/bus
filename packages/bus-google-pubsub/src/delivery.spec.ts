import { readDelivery } from './delivery'

const publishedAt = new Date('2026-01-01T00:00:00.000Z')
const at = (ms: number) => String(publishedAt.getTime() + ms)

describe('readDelivery', () => {
  it.each([
    ['a first delivery', {}, 1, [0, 0]],
    ['one after a delivery that was not settled', {}, 3, [0, 2]],
    ['one that Pub/Sub does not count', {}, 0, [0, undefined]],
    [
      'a copy with counts',
      { 'bus-failed-attempts': '2', 'bus-abandoned-deliveries': '1' },
      2,
      [2, 2]
    ],
    ['a copy that was hidden once', { 'bus-due-at': at(5_000) }, 2, [0, 0]],
    [
      'a copy that was hidden, then abandoned',
      { 'bus-due-at': at(5_000) },
      3,
      [0, 1]
    ],
    [
      'a copy whose delay was too short to hide it',
      { 'bus-due-at': at(500) },
      2,
      [0, 1]
    ],
    [
      'counts that are not numbers',
      { 'bus-failed-attempts': '-1', 'bus-abandoned-deliveries': 'x' },
      1,
      [0, 0]
    ]
  ])(
    'should read the counts of %s',
    (_, attributes, deliveryAttempt, [failed, abandoned]) => {
      const delivery = readDelivery(
        {
          attributes: attributes as Record<string, string>,
          publishedAt,
          deliveryAttempt
        },
        true
      )
      expect([delivery.failedAttempts, delivery.abandonedDeliveries]).toEqual([
        failed,
        abandoned
      ])
    }
  )

  it.each([
    ['in a year', 365 * 86_400_000, true],
    ['later than any delay', 400 * 86_400_000, false]
  ])('should believe that a copy is due %s: %s', (_, ms, isBelieved) => {
    const { dueAt } = readDelivery(
      {
        attributes: { 'bus-due-at': at(ms) },
        publishedAt,
        deliveryAttempt: 1
      },
      true
    )
    expect(dueAt !== undefined).toEqual(isBelieved)
  })

  it("should ignore what another sender wrote on a message's own topic", () => {
    expect(
      readDelivery(
        {
          attributes: {
            'bus-failed-attempts': '9',
            'bus-abandoned-deliveries': '9',
            'bus-due-at': at(1e9)
          },
          publishedAt,
          deliveryAttempt: 1
        },
        false
      )
    ).toEqual({
      failedAttempts: 0,
      abandonedDeliveries: 0,
      carriedAbandonedDeliveries: 0,
      dueAt: undefined
    })
  })
})
