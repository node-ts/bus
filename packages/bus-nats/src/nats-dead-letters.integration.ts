import { deadLetterTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { NatsTransport } from './nats-transport'
import { NatsTransportMessage } from './nats-transport-message'
import { NATS_URL, TestServer } from './test'

describe('NatsTransport dead letters', () => {
  const server = new TestServer()
  const { prefix } = server

  beforeAll(async () => server.connect())
  afterAll(async () => server.close())

  deadLetterTests(
    queueName =>
      new NatsTransport({
        queueName,
        prefix,
        connection: { servers: NATS_URL }
      }),
    {
      isShared: true,
      deleteQueue: async queueName => {
        await server.jsm.streams.delete(`${prefix}-queue~${queueName}`)
      },
      readHeaders: ({ raw }) =>
        Object.fromEntries(
          [...(raw as NatsTransportMessage).headers].map(([name, [value]]) => [
            name,
            value
          ])
        ),
      interruptedReplay: {
        script: join(__dirname, 'test/interrupted-replay.mts'),
        env: { PREFIX: prefix, NATS_URL }
      }
    }
  )
})
