import { ServiceBusClient } from '@azure/service-bus'
import { MessageNotSendable, TransportHeaders } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'
import { Mock } from 'typemoq'
import { MAX_SENT_PROPERTIES_BYTES } from './assert-sendable'
import { AzureServiceBusTransport } from './azure-service-bus-transport'
import { AzureServiceBusMessageTooLarge } from './error'
import { TestCommand } from './test'

describe('AzureServiceBusTransport sendable messages', () => {
  const sut = new AzureServiceBusTransport(
    { queueName: 'service' },
    Mock.ofType<ServiceBusClient>().object
  )

  const check = (
    attributes: Partial<MessageAttributes>,
    headers: TransportHeaders = {}
  ) =>
    sut.assertSendable({
      message: { $name: TestCommand.NAME, $version: 0 },
      attributes: { attributes: {}, stickyAttributes: {}, ...attributes },
      headers
    })

  const checkValue = (value: unknown) =>
    check({ stickyAttributes: { it: value as string } })

  const errorOf = (act: () => void): MessageNotSendable => {
    try {
      act()
    } catch (error) {
      expect(error).toBeInstanceOf(MessageNotSendable)
      return error as MessageNotSendable
    }
    throw new Error('Expected the message to be refused')
  }

  it.each<[string, unknown]>([
    ['an object', { a: 1 }],
    ['an empty array', []],
    ['2^64', 2 ** 64],
    ['-2^63', -(2 ** 63)],
    ['1e300', 1e300]
  ])('should refuse %s, naming the attribute', (_, value) => {
    expect(errorOf(() => checkValue(value)).message).toContain(
      `AzureServiceBusTransport can't send ${TestCommand.NAME}: its sticky attribute "it"`
    )
    expect(
      errorOf(() => check({ attributes: { it: value as string } })).message
    ).toContain('its attribute "it"')
    expect(errorOf(() => check({}, { it: value as string })).message).toContain(
      'its header "it"'
    )
  })

  // Each was sent to the emulator, which accepted it
  it.each<[string, unknown]>([
    ['2^63', 2 ** 63],
    ['the largest double below 2^64', 18_446_744_073_709_549_568],
    ['the lowest double above -2^63', -(2 ** 63) + 1024],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['a fraction', -1.5],
    ['null', null],
    ['undefined', undefined],
    ['a date', new Date()],
    ['an empty string', ''],
    ['an emoji', '😀'],
    ['a control character and a lone surrogate', '\u0000\ud800']
  ])('should accept %s', (_, value) =>
    expect(() => checkValue(value)).not.toThrow()
  )

  it('should accept any characters in a name', () =>
    expect(() =>
      check({ stickyAttributes: { '': 1, 'a b/é': 1, ['n'.repeat(300)]: 1 } })
    ).not.toThrow())

  it('should accept a name of 32,767 bytes with its prefix, and refuse a longer one', () => {
    const most = 32_767 - 'stickyAttributes.'.length
    const checkName = (name: string) =>
      check({ stickyAttributes: { [name]: 1 } })
    expect(() => checkName('x'.repeat(most))).not.toThrow()
    const { message } = errorOf(() => checkName(`${'x'.repeat(most - 1)}é`))
    expect(message).toContain('the name of its sticky attribute "xxx')
    expect(message).toContain('is 32768 bytes')
    expect(message.length).toBeLessThan(400)
  })

  // Received as text, so a retry sends them as text
  it.each<[string, number, number]>([
    ['2^63', 2 ** 63, 19],
    ['a number under -2^53', -(2 ** 62), 20],
    ['2^53, which is the lowest', 2 ** 53, 16],
    ['a safe integer', 2 ** 53 - 1, 8],
    ['a fraction', 1.5, 8]
  ])('should count %s as %d in %i bytes', (_, value, bytes) => {
    const fixed =
      TestCommand.NAME.length +
      8 +
      ('stickyAttributes.it'.length + bytes + 8) +
      ('correlationId'.length + 8)
    const checkWith = (length: number) =>
      check({
        stickyAttributes: { it: value },
        correlationId: 'x'.repeat(length)
      })
    const most = MAX_SENT_PROPERTIES_BYTES - fixed
    expect(() => checkWith(most)).not.toThrow()
    errorOf(() => checkWith(most + 1))
  })

  it('should accept text of 32,767 bytes, and refuse more', () => {
    expect(() => checkValue('x'.repeat(32_767))).not.toThrow()
    const { message } = errorOf(() => checkValue(`${'x'.repeat(32_766)}é`))
    expect(message).toContain('32768 bytes')
    expect(message).not.toContain('xxx')
  })

  it('should accept a messageId of 128 characters, and refuse a longer one', () => {
    expect(() => check({ messageId: 'é'.repeat(128) })).not.toThrow()
    expect(
      errorOf(() => check({ messageId: 'x'.repeat(129) })).message
    ).toContain('its messageId is 129 characters')
  })

  it('should refuse a correlationId that is not text', () => {
    errorOf(() => check({ correlationId: [] as unknown as string }))
  })

  it('should accept properties of 57,344 bytes in all, and refuse more', () => {
    const attributes = { replyTo: 'é', attributes: { count: 1, flag: true } }
    const other =
      TestCommand.NAME.length +
      8 +
      ('replyTo'.length + 2 + 8) +
      ('attributes.count'.length + 8 + 8) +
      ('attributes.flag'.length + 8 + 8) +
      ('correlationId'.length + 8)
    const most = MAX_SENT_PROPERTIES_BYTES - other

    expect(() =>
      check({ ...attributes, correlationId: 'x'.repeat(most) })
    ).not.toThrow()
    const { message } = errorOf(() =>
      check({ ...attributes, correlationId: 'x'.repeat(most + 1) })
    )
    expect(message).toContain('57345 bytes, and the most is 57344')
    expect(message).toContain('The largest is its correlationId')
  })

  it('should throw a MessageNotSendable for a message that is too large', () => {
    const error = new Error('Too large')
    const sut = new AzureServiceBusMessageTooLarge(TestCommand.NAME, 5, error)
    expect(sut).toBeInstanceOf(MessageNotSendable)
    expect(sut).toBeInstanceOf(AzureServiceBusMessageTooLarge)
    expect(sut).toMatchObject({
      messageName: TestCommand.NAME,
      transportName: 'AzureServiceBusTransport',
      bodySize: 5,
      error,
      help: expect.stringContaining('blob storage')
    })
  })
})
