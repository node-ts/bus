import { transportLeaseTests } from '@node-ts/bus-test'
import { join } from 'node:path'
import { NatsTransport } from './nats-transport'
import { NATS_URL, TestServer } from './test'

const LEASE_MS = 1_000

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server

  beforeAll(async () => server.connect())
  afterAll(async () => server.close())

  transportLeaseTests(
    queueName =>
      new NatsTransport({
        queueName,
        prefix,
        connection: { servers: NATS_URL },
        ackWaitMs: LEASE_MS
      }),
    LEASE_MS,
    join(__dirname, 'test/crashing-service.mts'),
    { PREFIX: prefix, NATS_URL, ACK_WAIT_MS: String(LEASE_MS) }
  )
})
