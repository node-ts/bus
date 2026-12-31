import { transportCrashTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { NatsTransport } from './nats-transport'
import { NATS_URL, TestServer } from './test'

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server

  beforeAll(async () => server.connect())
  afterAll(async () => server.close())

  transportCrashTests(
    queueName =>
      new NatsTransport({
        queueName,
        prefix,
        connection: { servers: NATS_URL },
        ackWaitMs: 3_000
      }),
    join(__dirname, 'test/crashing-service.mts'),
    { PREFIX: prefix, NATS_URL },
    async queueName => server.takeDeadLetters(queueName)
  )
})
