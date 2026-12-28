import {
  MessageSerializer,
  ReceivedMessageInvalid,
  serializeError
} from '@node-ts/bus-core'
import { ConsumeMessage } from 'amqplib'
import { Mock } from 'typemoq'
import { toTransportMessage } from './rabbitmq-message-format'

describe('toTransportMessage', () => {
  describe.each(['attributes', 'stickyAttributes'])(
    "when the %s header isn't JSON",
    header => {
      let error: unknown

      beforeAll(() => {
        const received = {
          content: Buffer.from('{}'),
          fields: {},
          properties: { headers: { [header]: 'recognisable' } }
        } as unknown as ConsumeMessage
        try {
          toTransportMessage(
            received,
            Mock.ofType<MessageSerializer>().object,
            'retry'
          )
        } catch (caught) {
          error = caught
        }
      })

      it('should throw ReceivedMessageInvalid, which names the header', () => {
        expect(error).toBeInstanceOf(ReceivedMessageInvalid)
        expect((error as Error).message).toContain(`${header} header`)
      })

      it('should not have its value in the error, which is logged', () => {
        expect(JSON.stringify(serializeError(error))).not.toContain(
          'recognisable'
        )
      })
    }
  )
})
