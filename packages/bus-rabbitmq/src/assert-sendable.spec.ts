import {
  CoreDependencies,
  DefaultHandlerRegistry,
  JsonSerializer,
  Logger,
  MessageNotSendable,
  MessageSerializer,
  TransportHeaders
} from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { Mock } from 'typemoq'
import { MAX_SENT_HEADERS, sizeOfHeaders } from './headers-size'
import { RabbitMqTransport } from './rabbitmq-transport'
import { TestCommand } from './test'

describe('RabbitMqTransport sendable messages', () => {
  const sut = new RabbitMqTransport({
    queueName: 'service',
    connectionString: 'amqp://localhost'
  })

  beforeAll(() =>
    sut.prepare({
      loggerFactory: () => Mock.ofType<Logger>().object,
      messageSerializer: new MessageSerializer(
        new JsonSerializer(),
        new DefaultHandlerRegistry(),
        { messages: {}, types: {} }
      )
    } as unknown as CoreDependencies)
  )

  const check = (
    attributes: Partial<MessageAttributes>,
    headers: TransportHeaders = {}
  ) =>
    sut.assertSendable({
      message: { $name: TestCommand.NAME, $version: 0 },
      attributes: {
        messageId: 'id',
        attributes: {},
        stickyAttributes: {},
        ...attributes
      },
      headers
    })

  const errorOf = (act: () => void): MessageNotSendable => {
    try {
      act()
    } catch (error) {
      expect(error).toBeInstanceOf(MessageNotSendable)
      return error as MessageNotSendable
    }
    throw new Error('Expected the message to be refused')
  }

  describe.each(['correlationId', 'messageId', 'replyTo'])(
    'when the %s is near the limit',
    name => {
      it('should accept 255 bytes, and refuse more', () => {
        expect(() => check({ [name]: 'x'.repeat(255) })).not.toThrow()
        const { message } = errorOf(() =>
          check({ [name]: `${'x'.repeat(254)}é` })
        )
        expect(message).toContain(
          `RabbitMqTransport can't send ${TestCommand.NAME}: its ${name}`
        )
      })

      it('should accept none', () =>
        expect(() => check({ [name]: undefined })).not.toThrow())
    }
  )

  describe('when a native header is near what AMQP allows', () => {
    it('should accept a name of 255 bytes, and refuse a longer one', () => {
      expect(() => check({}, { ['n'.repeat(255)]: 1 })).not.toThrow()
      expect(
        errorOf(() => check({}, { ['n'.repeat(256)]: 1 })).message
      ).toContain('the name of its header "nnn')
    })

    it.each([NaN, Infinity, -Infinity, -1e300])(
      'should refuse the number %s',
      count =>
        expect(errorOf(() => check({}, { count })).message).toContain(
          'its header "count"'
        )
    )

    it.each([0, -1.5, 1e300, 2 ** 64, -(2 ** 63)])(
      'should accept the number %s',
      count => expect(() => check({}, { count })).not.toThrow()
    )
  })

  describe('when the headers are near the limit', () => {
    const empty = sizeOfHeaders({
      attributes: '{}',
      stickyAttributes: JSON.stringify({ large: '' })
    })

    it('should accept the most that fits, and refuse more, naming the largest attribute', () => {
      const most = MAX_SENT_HEADERS - empty
      expect(() =>
        check({ stickyAttributes: { large: 'x'.repeat(most) } })
      ).not.toThrow()
      const { message } = errorOf(() =>
        check({
          attributes: {},
          stickyAttributes: { small: 1, large: 'x'.repeat(most) }
        })
      )
      expect(message).toContain(`the most is ${MAX_SENT_HEADERS}`)
      expect(message).toContain('The largest is its sticky attribute "large"')
      expect(message).not.toContain('xxx')
    })
  })

  describe('when attributes have names and values other brokers refuse', () => {
    it.each<[string, unknown]>([
      ['a b', '😀'],
      ['é', [1]],
      ['', { a: 1 }],
      ['number', NaN],
      ['control', '\u0000\uffff']
    ])('should accept %j', (name, value) =>
      expect(() =>
        check({ stickyAttributes: { [name]: value as string } })
      ).not.toThrow()
    )
  })
})
