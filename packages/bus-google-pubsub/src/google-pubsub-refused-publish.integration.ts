import { PubSub } from '@google-cloud/pubsub'
import { serializeError } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { once } from 'node:events'
import { createServer, Http2Server } from 'node:http2'
import { AddressInfo } from 'node:net'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { configureBus } from './test'

const ReplyCommand = defineCommand('@node-ts/bus-google-pubsub/reply-command')<{
  value: string
}>()

const ADDRESS = 'projects/chosen-by-sender/topics/private.queue'

/**
 * Refuses every request with a gRPC status, and what Google's text would say
 */
const refuseWith = async (status: number): Promise<Http2Server> => {
  const server = createServer()
  server.on('stream', stream => {
    stream.respond(
      {
        ':status': 200,
        'content-type': 'application/grpc',
        'grpc-status': String(status),
        'grpc-message': `Refused for ${ADDRESS}`
      },
      { endStream: true }
    )
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return server
}

describe('GooglePubSubTransport', () => {
  describe.each([
    ['PERMISSION_DENIED', 7],
    ['INVALID_ARGUMENT', 3],
    ['NOT_FOUND', 5]
  ])('when a reply is refused with %s', (_, status) => {
    let server: Http2Server
    let error: unknown

    beforeAll(async () => {
      server = await refuseWith(status)
      const { port } = server.address() as AddressInfo
      const pubsub = new PubSub({
        projectId: 'refused',
        apiEndpoint: `http://127.0.0.1:${port}`
      })
      const sut = new GooglePubSubTransport(
        { queueName: 'refused', projectId: 'refused' },
        pubsub
      )
      const bus = configureBus(sut).asSendOnly().build()
      await bus.initialize()
      error = await sut
        .sendToAddress(ADDRESS, ReplyCommand({ value: 'x' }))
        .catch((refusal: unknown) => refusal)
      await bus.dispose()
    })

    afterAll(() => {
      server.close()
    })

    it('should reject without the address, which its sender chose', () => {
      expect(error).toBeInstanceOf(Error)
      expect(JSON.stringify(serializeError(error))).not.toContain(
        'chosen-by-sender'
      )
    })
  })
})
