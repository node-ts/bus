import { MessageFailure, toFailureHeader } from '@node-ts/bus-core'
import { limitFailure } from './limit-failure'
import { splitAttributes } from './message-attributes'

const createFailure = (fill: string, count: number): MessageFailure => ({
  error: {
    name: 'Error',
    message: fill.repeat(count),
    stack: `Error\n${fill.repeat(count)}`
  },
  failedAttempts: 10,
  failedAt: '2026-01-01T00:00:00.000Z',
  endpoint: 'billing',
  messageId: 'message-id'
})

const partsOf = (failure: MessageFailure) =>
  Object.keys(splitAttributes({ failure: toFailureHeader(failure) })).length

describe('limitFailure', () => {
  it('should leave a failure that fits', () => {
    const failure = createFailure('x', 100)
    expect(limitFailure(failure, 8)).toBe(failure)
  })

  it.each(['x', 'ä', '😀', '\n', '\u0000', '"'])(
    'should fit any text in any number of parts (%j)',
    fill => {
      for (let parts = 1; parts <= 8; parts++) {
        const limited = limitFailure(createFailure(fill, 9_000), parts)!
        expect(partsOf(limited)).toBeLessThanOrEqual(parts)
        expect(limited.error.message.length).toBeGreaterThan(1)
        expect(limited).toMatchObject({
          failedAttempts: 10,
          endpoint: 'billing'
        })
      }
    }
  )

  it('should give nothing when there is no room', () => {
    expect(limitFailure(createFailure('x', 100), 0)).toBeUndefined()
  })
})
