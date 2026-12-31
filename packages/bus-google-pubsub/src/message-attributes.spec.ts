import { TransportHeaderReserved } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { GooglePubSubAttributesInvalid } from './error'
import {
  joinAttributes,
  splitAttributes,
  toMessageAttributes,
  toNativeAttributes,
  withoutCopyAttributes
} from './message-attributes'

const none: MessageAttributes = { attributes: {}, stickyAttributes: {} }

describe('toNativeAttributes', () => {
  it('should be read back as it was', () => {
    const attributes: MessageAttributes = {
      messageId: 'a',
      correlationId: 'b',
      sentAt: '2026-01-01T00:00:00.000Z',
      replyTo: 'projects/shop/topics/billing.queue',
      attributes: { number: 1, text: 'ü', flag: true },
      stickyAttributes: { tenant: 'x' }
    }
    expect(
      toMessageAttributes(toNativeAttributes(attributes, { traceparent: '1' }))
    ).toEqual(attributes)
  })

  it('should leave out what is empty', () => {
    expect(toNativeAttributes(none, {})).toEqual({})
  })

  it.each([
    'messageId',
    'bus-failure',
    'bus-due-at',
    'googclient_x',
    'Google-Trace',
    'CloudPubSubDeadLetterSourceTopicPublishTime',
    'traceparent.part1'
  ])('should refuse a header named %s', name => {
    expect(() => toNativeAttributes(none, { [name]: 'x' })).toThrow(
      TransportHeaderReserved
    )
  })
})

describe('toMessageAttributes', () => {
  it.each(['{', '[]', 'null', '1', '"text"'])(
    'should refuse %s without quoting it',
    text => {
      const read = () => toMessageAttributes({ attributes: text })
      expect(read).toThrow(GooglePubSubAttributesInvalid)
    }
  )
})

describe('splitAttributes', () => {
  it.each([
    ['ASCII', 'x'.repeat(5_000)],
    ['characters of 2 bytes', `x${'ä'.repeat(2_000)}`],
    ['characters of 3 bytes', `xx${'€'.repeat(2_000)}`],
    ['characters of 4 bytes', `xxx${'😀'.repeat(2_000)}`],
    ['a full value', 'x'.repeat(1_024)],
    ['two full parts', 'x'.repeat(2_048)],
    ['a short one', 'x']
  ])('should split %s so that it can be joined', (_, value) => {
    const native = splitAttributes({ value, other: 'y' })
    Object.values(native).forEach(part => {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(1_024)
    })
    expect(joinAttributes(native)).toEqual({ value, other: 'y' })
  })
})

describe('joinAttributes', () => {
  it("should leave another sender's attribute that only looks like a part", () => {
    const native = { 'report.part1': 'a', report: 'b', 'x.part1': 'c' }
    expect(joinAttributes(native)).toEqual(native)
  })
})

describe('withoutCopyAttributes', () => {
  it('should keep only what the sender set', () => {
    expect(
      withoutCopyAttributes({
        messageId: 'a',
        traceparent: 'b',
        'bus-failed-attempts': '1',
        'bus-abandoned-deliveries': '1',
        'bus-due-at': '1',
        'bus-failure': '{}',
        CloudPubSubDeadLetterSourceDeliveryCount: '100'
      })
    ).toEqual({ messageId: 'a', traceparent: 'b' })
  })
})
