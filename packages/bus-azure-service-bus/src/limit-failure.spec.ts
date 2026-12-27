import { ServiceBusReceivedMessage } from '@azure/service-bus'
import {
  createMessageFailure,
  fromFailureHeader,
  MessageFailure,
  toFailureHeader
} from '@node-ts/bus-core'
import {
  limitFailure,
  MAX_FAILURE_BYTES,
  roomForFailure,
  sizeOfFailure
} from './limit-failure'

const failureOf = (text: string, messageId = 'id'): MessageFailure => {
  const error = new Error(text.repeat(5_000))
  error.name = text.repeat(300)
  return createMessageFailure(error, {
    failedAttempts: 3,
    endpoint: 'orders',
    messageId
  })
}

describe('limitFailure', () => {
  describe('when the failure fits', () => {
    it('should leave it as it is', () => {
      const failure = createMessageFailure(new TypeError('漢字 "quoted"'), {
        failedAttempts: 1,
        endpoint: 'orders',
        messageId: 'id'
      })
      expect(limitFailure(failure, MAX_FAILURE_BYTES)).toEqual(failure)
    })
  })

  describe.each([
    ['letters', 'x'],
    ['Chinese', '漢'],
    ['emoji', '😀'],
    ['control characters, which JSON writes in 6 bytes', '\u0001'],
    ['quotes', '"'],
    ['half of a surrogate pair', '\ud800']
  ])('when the error is all %s', (_, text) => {
    const failure = failureOf(text)
    const limited = limitFailure(failure, MAX_FAILURE_BYTES)!

    it('should fit, and still be readable', () => {
      expect(sizeOfFailure(limited)).toBeLessThanOrEqual(MAX_FAILURE_BYTES)
      expect(fromFailureHeader(toFailureHeader(limited))).toEqual(limited)
    })

    it('should keep the start of the name, message and stack, without splitting a character', () => {
      const start = text.repeat(20)
      expect(limited.error.name.startsWith(start)).toBe(true)
      expect(limited.error.message.startsWith(start)).toBe(true)
      expect(limited.error.stack?.startsWith(start.slice(0, 4))).toBe(true)
      expect(limited.error.message).toMatch(/…$/)
      if (text === '😀') {
        expect(limited.error.message).toMatch(/^(😀)+…$/u)
      }
    })

    it('should fit in any number of bytes, or leave nothing', () => {
      for (let maxBytes = -100; maxBytes < MAX_FAILURE_BYTES; maxBytes += 7) {
        const shortened = limitFailure(failure, maxBytes)
        const size = shortened ? sizeOfFailure(shortened) : maxBytes
        expect(size).toBeLessThanOrEqual(maxBytes)
      }
    })

    it('should keep the rest of the failure', () => {
      expect({ ...limited, error: failure.error }).toEqual(failure)
    })
  })

  describe('when the id of the message, which its sender chose, is very long', () => {
    it('should shorten it too', () => {
      const limited = limitFailure(
        failureOf('漢', 'm'.repeat(30_000)),
        MAX_FAILURE_BYTES
      )!
      expect(sizeOfFailure(limited)).toBeLessThanOrEqual(MAX_FAILURE_BYTES)
      expect(limited.messageId).toMatch(/^m+…$/)
    })
  })

  describe('when there is less room', () => {
    it('should shorten the stack rather than the message', () => {
      const limited = limitFailure(failureOf('x'), 3_000)!
      expect(sizeOfFailure(limited)).toBeLessThanOrEqual(3_000)
      expect(limited.error.message).toMatch(/^x{997}…$/)
      expect(limited.error.stack!.length).toBeLessThan(500)
    })

    it('should leave out the stack, then shorten the message', () => {
      const { error } = limitFailure(failureOf('x'), 1_500)!
      expect(error).not.toHaveProperty('stack')
      expect(error.message).toMatch(/^x{400,}…$/)
    })

    it('should leave nothing when there is no room for the message', () => {
      expect(limitFailure(failureOf('x'), 500)).toBeUndefined()
    })
  })
})

describe('roomForFailure', () => {
  const properties = {
    messageId: 'id',
    applicationProperties: { a: 'x'.repeat(30_000) }
  }
  const message = {
    ...properties,
    _rawAmqpMessage: properties
  } as unknown as ServiceBusReceivedMessage

  it('should leave room for the name of the queue, which Service Bus adds', () => {
    const difference =
      roomForFailure(message, 'q') - roomForFailure(message, 'q'.repeat(208))
    expect(difference).toEqual(207)
    expect(roomForFailure(message, 'q')).toBeLessThan(65_536 - 30_000 - 25)
  })

  it('should still measure the message if the client gives no raw one', () => {
    const withoutRaw = { ...message, _rawAmqpMessage: undefined }
    const room = roomForFailure(
      withoutRaw as unknown as ServiceBusReceivedMessage,
      'orders'
    )
    expect(room).toBeLessThan(65_536 - 30_000)
    expect(room).toBeGreaterThan(65_536 - 31_000)
  })
})
