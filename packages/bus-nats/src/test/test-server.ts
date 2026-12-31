import {
  jetstream,
  JetStreamClient,
  JetStreamManager,
  jetstreamManager,
  JsMsg
} from '@nats-io/jetstream'
import {
  connect,
  headers as createHeaders,
  NatsConnection
} from '@nats-io/transport-node'
import { FAILURE_HEADER, fromFailureHeader, sleep } from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { DeadLetteredMessageWithHeaders } from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { connect as connectSocket } from 'node:net'

export const NATS_URL = process.env.NATS_URL || 'nats://localhost:4222'

/**
 * A connection of a test's own to NATS. It only touches streams with the prefix of this run, since others may share the
 * server.
 */
export class TestServer {
  readonly prefix = `bus-test-${randomUUID()}`
  nc: NatsConnection
  js: JetStreamClient
  jsm: JetStreamManager

  async connect(): Promise<void> {
    this.nc = await connect({ servers: NATS_URL })
    this.jsm = await jetstreamManager(this.nc)
    this.js = jetstream(this.nc)
  }

  /**
   * Deletes the streams of this run, and closes the connection
   */
  async close(): Promise<void> {
    for await (const name of this.jsm.streams.names()) {
      if (name.startsWith(this.prefix)) {
        await this.jsm.streams.delete(name)
      }
    }
    await this.nc.close()
  }

  /**
   * Publishes a message as a service that doesn't use the bus would
   */
  async publish(
    subject: string,
    body: string,
    attributes?: Partial<MessageAttributes>
  ): Promise<void> {
    const headers = createHeaders()
    if (attributes) {
      headers.set('bus-attributes', JSON.stringify(attributes))
    }
    await this.js.publish(subject, body, { headers })
  }

  /**
   * Publishes a message with headers that the client wouldn't write, but other clients do
   * @param headers all the lines, from `NATS/1.0` to the empty one
   */
  async publishRaw(
    subject: string,
    headers: string,
    body: string
  ): Promise<void> {
    const { hostname, port } = new URL(NATS_URL)
    const headerSize = Buffer.byteLength(headers)
    const size = headerSize + Buffer.byteLength(body)
    const socket = connectSocket(Number(port || 4222), hostname)
    socket.write(
      `CONNECT {"headers":true,"verbose":false}\r\nHPUB ${subject} ${headerSize} ${size}\r\n${headers}${body}\r\nPING\r\n`
    )
    for await (const data of socket) {
      if (String(data).includes('PONG')) {
        break
      }
    }
    // Leaving the loop closed it
  }

  /**
   * Counts the messages in a stream, of one subject or all
   */
  async count(stream: string, subject = '>'): Promise<number> {
    const { state } = await this.jsm.streams.info(stream, {
      subjects_filter: subject
    })
    return Object.values(state.subjects ?? {}).reduce(
      (total, count) => total + count,
      0
    )
  }

  /**
   * Waits for a dead letter of a queue, then reads and deletes them all
   */
  async takeDeadLetters(
    queueName: string
  ): Promise<DeadLetteredMessageWithHeaders[]> {
    const stream = `${this.prefix}-dead-letters`
    // The names that the shared suites use only have this to encode
    const queue = queueName.replaceAll('/', '=2F')
    const subject = `${this.prefix}.dead-letter.${queue}`
    while (!(await this.count(stream, subject))) {
      await sleep(50)
    }
    const { name } = await this.jsm.consumers.add(stream, {
      ack_policy: 'none',
      filter_subject: subject,
      inactive_threshold: 10_000_000_000
    })
    const consumer = await this.js.consumers.get(stream, name)
    const messages: JsMsg[] = []
    const { num_pending: pending } = await consumer.info()
    while (messages.length < pending) {
      const message = await consumer.next()
      if (message) {
        messages.push(message)
      }
    }
    await consumer.delete()
    for (const { seq } of messages) {
      await this.jsm.streams.deleteMessage(stream, seq)
    }
    return messages.map(message => {
      const headers = Object.fromEntries(
        [...(message.headers ?? [])].map(([header, [value]]) => [header, value])
      )
      return {
        message: message.json<Message>(),
        attributes: JSON.parse(
          headers['bus-attributes'] ?? '{}'
        ) as MessageAttributes,
        headers,
        failure: fromFailureHeader(headers[FAILURE_HEADER])
      }
    })
  }
}
