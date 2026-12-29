import {
  defineCommand,
  MessageOf,
  MessageSchemaMismatch
} from '@node-ts/bus-messages'
import { z } from 'zod'
import { ReceivedMessageNotSendable } from '../outgoing-message'
import { receivedMessage } from './received-message'
import { handlerContext } from './recording-handler-context'

const PlaceOrder = defineCommand('test/place-order', { version: 2 })(
  z.object({
    orderId: z.string(),
    placedAt: z.iso.datetime().transform(text => new Date(text))
  })
)
const Ping = defineCommand('test/ping')(
  z.object({ count: z.number().default(1) })
)

describe('receivedMessage', () => {
  describe('when the fields match the schema', () => {
    let sut: MessageOf<typeof PlaceOrder>

    beforeAll(() => {
      sut = receivedMessage(PlaceOrder, {
        orderId: '1',
        placedAt: '2026-01-01T00:00:00Z'
      })
    })

    it('should give the message a handler gets', () => {
      expect(sut).toEqual({
        orderId: '1',
        placedAt: new Date('2026-01-01T00:00:00Z'),
        $name: 'test/place-order',
        $version: 2
      })
    })

    it('should not need fields that are all optional', () => {
      expect(receivedMessage(Ping)).toEqual({
        count: 1,
        $name: 'test/ping',
        $version: 0
      })
    })
  })

  describe('when a handler sends the message on', () => {
    it.each(['send', 'publish', 'reply'] as const)(
      'should reject %s(), as the bus does',
      async method => {
        await expect(
          handlerContext()[method](receivedMessage(Ping))
        ).rejects.toBeInstanceOf(ReceivedMessageNotSendable)
      }
    )
  })

  describe("when the fields don't match the schema", () => {
    it('should throw, as creating it does', () => {
      expect(() =>
        receivedMessage(PlaceOrder, { orderId: '1', placedAt: 'yesterday' })
      ).toThrow(MessageSchemaMismatch)
    })
  })
})
