import { TestSystemMessage, transportTests } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { NatsTransport } from './nats-transport'
import { NatsTransportConfiguration } from './nats-transport-configuration'
import { NATS_URL, TestServer } from './test'

jest.setTimeout(30_000)

describe('NatsTransport', () => {
  const server = new TestServer()
  const { prefix } = server
  const configuration: NatsTransportConfiguration = {
    queueName: 'bus-nats-test',
    prefix,
    connection: { servers: NATS_URL }
  }
  // A stream that others manage, which a custom handler receives from
  const externalSubject = `${prefix}-external.system-message`

  beforeAll(async () => {
    await server.connect()
    await server.jsm.streams.add({
      name: `${prefix}-external`,
      subjects: [`${prefix}-external.*`]
    })
  })
  afterAll(async () => server.close())

  transportTests(
    new NatsTransport(configuration),
    async systemMessage =>
      server.publish(externalSubject, JSON.stringify(new TestSystemMessage()), {
        messageId: randomUUID(),
        attributes: { systemMessage },
        stickyAttributes: {}
      }),
    externalSubject,
    async () => server.takeDeadLetters(configuration.queueName),
    undefined,
    { reportsUnreadableMessages: true }
  )
})
