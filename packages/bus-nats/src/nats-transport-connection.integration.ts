import { ServerAddress, transportConnectionTests } from '@node-ts/bus-test'
import { NatsTransport } from './nats-transport'
import { NATS_URL, TestServer } from './test'

const { hostname, port } = new URL(NATS_URL)
const natsAddress = { host: hostname, port: Number(port || 4222) }

jest.setTimeout(30_000)

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server

  beforeAll(async () => server.connect())
  afterAll(async () => server.close())

  const createTransport = ({ host, port: proxyPort }: ServerAddress) =>
    new NatsTransport({
      queueName: 'connection-test',
      prefix,
      connection: {
        servers: `${host}:${proxyPort}`,
        // Those of a cluster would lead around the proxy
        ignoreClusterUpdates: true
      },
      ackWaitMs: 3_000
    })

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(createTransport(natsAddress).connectionHealth()).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(natsAddress, createTransport, {
    keepsConnecting: false,
    countsAbandonedDeliveries: true,
    noticesFrozenBroker: true
  })
})
