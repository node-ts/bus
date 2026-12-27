import type { ServiceBusReceivedMessage } from '@azure/service-bus'
import { TransportHeaderReserved } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import {
  ApplicationProperties,
  convertProperties,
  toApplicationProperties,
  toFailedAttempts,
  toMessageAttributes,
  toPropertyValue
} from './message-properties'

describe('message-properties', () => {
  describe('when converting attributes and headers to application properties and back', () => {
    const messageAttributes: MessageAttributes = {
      correlationId: 'correlation-1',
      messageId: 'message-1',
      sentAt: '2026-10-08T00:00:00.000Z',
      replyTo: 'orders',
      attributes: { flag: true, off: false, zero: 0, name: 'x', empty: '' },
      stickyAttributes: { tenant: 'acme', missing: undefined }
    }
    let properties: ApplicationProperties
    let readBack: MessageAttributes

    beforeAll(() => {
      properties = toApplicationProperties(messageAttributes, {
        'x-tenant': 'acme'
      })
      readBack = toMessageAttributes({
        applicationProperties: properties,
        correlationId: messageAttributes.correlationId,
        replyTo: messageAttributes.replyTo
      })
    })

    it('should write each header under its own name', () => {
      expect(properties['x-tenant']).toEqual('acme')
    })

    it('should not write correlationId and replyTo, which are native fields', () => {
      expect(properties).not.toHaveProperty('correlationId')
      expect(properties).not.toHaveProperty('replyTo')
    })

    it('should leave out undefined values', () => {
      expect(properties).not.toHaveProperty('stickyAttributes.missing')
    })

    it('should read the attributes back with their values and types', () => {
      expect(readBack).toEqual({
        ...messageAttributes,
        stickyAttributes: { tenant: 'acme' }
      })
    })
  })

  describe('when a header has a name the transport writes itself', () => {
    it.each([
      'messageId',
      'sentAt',
      'failedAttempts',
      'bus-failure',
      'DeadLetterReason',
      'attributes.a',
      'stickyAttributes.b'
    ])('should throw TransportHeaderReserved for %s', name => {
      expect(() =>
        toApplicationProperties(
          { attributes: {}, stickyAttributes: {} },
          { [name]: 'x' }
        )
      ).toThrow(TransportHeaderReserved)
    })
  })

  describe('when converting a property value', () => {
    /**
     * A value as the client gives it: a view of the message's bytes, in which it follows its type code
     */
    const received = (typeCode: number, hex: string) =>
      Buffer.from(
        `${typeCode.toString(16).padStart(2, '0')}${hex}`,
        'hex'
      ).subarray(1)
    const uuidBytes = '00112233445566778899aabbccddeeff'
    const uuid = '00112233-4455-6677-8899-aabbccddeeff'

    it.each<[string, unknown, unknown]>([
      ['a long', received(0x81, 'f000000000000001'), '-1152921504606846975'],
      ['a ulong', received(0x80, 'f000000000000001'), '17293822569102704641'],
      ['a uuid', received(0x98, uuidBytes), uuid],
      [
        'a decimal as Service Bus sends it',
        received(0x94, '0c3c00000000000000000000000007cb'),
        '19.95'
      ],
      [
        'a decimal as AMQP defines it',
        received(0x94, 'b03c00000000000000000000000007cb'),
        '-19.95'
      ],
      [
        'a decimal .NET has no value for',
        received(0x94, '000000000000000000000000000007cb'),
        'AAAAAAAAAAAAAAAAAAAHyw=='
      ],
      ['8 bytes of an unknown type', received(0x01, 'ffffffffffffffff'), '-1'],
      ['16 bytes of an unknown type', received(0x01, uuidBytes), uuid],
      ['other bytes', received(0x74, '00000001'), 'AAAAAQ=='],
      ['a described value', { descriptor: 'd', value: 5 }, 5],
      ['a date', new Date(1_767_000_000_000), 1_767_000_000_000],
      ['a whole number over 2^53', 2 ** 60, '1152921504606847000'],
      ['a whole number over 2^64', 1e300, '1e+300'],
      ['a whole number under -2^63', -(2 ** 63), '-9223372036854776000'],
      ['NaN', NaN, 'NaN'],
      ['undefined', undefined, null]
    ])('should convert %s', (_, value, expected) => {
      expect(toPropertyValue(value)).toEqual(expected)
    })

    it.each([
      ['a string', 'a'],
      ['a boolean', false],
      ['the largest whole number JavaScript is exact for', 2 ** 53 - 1],
      ['a fraction', -1.5],
      ['Infinity', Infinity],
      ['null', null]
    ])('should keep %s', (_, value) => {
      expect(toPropertyValue(value)).toEqual(value)
    })
  })

  describe('when converting a binary value', () => {
    /**
     * A binary value as the client gives it: a view of the message's bytes, in which it follows its type code and
     * its length, which is 1 byte, or 4 over 255 bytes
     */
    const binary = (data: Buffer) => {
      const long = data.length > 255
      const prefix = Buffer.alloc(long ? 5 : 2)
      if (long) {
        prefix.writeUInt8(0xb0)
        prefix.writeUInt32BE(data.length, 1)
      } else {
        prefix.writeUInt8(0xa0)
        prefix.writeUInt8(data.length, 1)
      }
      return Buffer.concat([prefix, data]).subarray(prefix.length)
    }
    const fixed = (typeCode: number, data: string) =>
      Buffer.concat([Buffer.from([typeCode]), Buffer.from(data)]).subarray(1)

    it.each([
      'order-1',
      'order-12',
      'order-1234567890',
      'commande-n\u00b0-1',
      'a'.repeat(255),
      'a'.repeat(256),
      'a'.repeat(300),
      ''
    ])('should read the text %j', text => {
      expect(toPropertyValue(binary(Buffer.from(text)))).toEqual(text)
    })

    it.each([4, 8, 16, 300])(
      'should read %i bytes that are not UTF-8 as base64',
      length => {
        const bytes = Buffer.alloc(length, 0xff)
        expect(toPropertyValue(binary(bytes))).toEqual(bytes.toString('base64'))
      }
    )

    it('should still read a ulong whose bytes are text as a number', () => {
      expect(toPropertyValue(fixed(0x80, 'order-12'))).toEqual(
        '8030591472425054514'
      )
    })

    it('should still read a uuid whose bytes are text as a uuid', () => {
      expect(toPropertyValue(fixed(0x98, 'order-1234567890'))).toEqual(
        '6f726465-722d-3132-3334-353637383930'
      )
    })

    it('should read a binary message id and correlation id as their text', () => {
      const message = {
        messageId: binary(Buffer.from('message-1')),
        correlationId: binary(Buffer.from('order-1'))
      } as unknown as ServiceBusReceivedMessage
      convertProperties(message)
      expect(message).toMatchObject({
        messageId: 'message-1',
        correlationId: 'order-1'
      })
    })
  })

  describe("when converting a received message's properties", () => {
    const uuidBytes = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
    const uuid = '00112233-4455-6677-8899-aabbccddeeff'

    it('should convert native ids that are not strings', () => {
      const message = {
        messageId: 42,
        correlationId: uuidBytes
      } as ServiceBusReceivedMessage
      convertProperties(message)
      expect(message).toMatchObject({ messageId: '42', correlationId: uuid })
    })

    it('should leave out native ids the message does not have', () => {
      const message = { body: '' } as ServiceBusReceivedMessage
      convertProperties(message)
      expect(message.messageId).toBeUndefined()
      expect(message.correlationId).toBeUndefined()
    })
  })

  describe('when reading failed attempts', () => {
    it('should be 0 for a message that has not been retried', () => {
      expect(toFailedAttempts({ applicationProperties: {} })).toEqual(0)
    })

    it('should read the failedAttempts property of a retry copy', () => {
      expect(
        toFailedAttempts({ applicationProperties: { failedAttempts: 3 } })
      ).toEqual(3)
    })
  })
})
