import { EventEmitter, once } from 'node:events'
import { AddressInfo, connect, createServer, Server, Socket } from 'node:net'

const AMQP_PORT = 5672
/**
 * An AMQP frame is a type (1 byte), a channel (2), a size (4), that many bytes, and an end marker (1)
 */
const FRAME_HEADER_BYTES = 7
const FRAME_END = 0xce

/**
 * Builds the frame of a method of the AMQP `connection` class, on channel 0
 */
const connectionFrame = (method: number, methodArguments: Buffer): Buffer => {
  const payload = Buffer.concat([
    Buffer.from([0, 10, 0, method]),
    methodArguments
  ])
  const header = Buffer.from([1, 0, 0, 0, 0, 0, 0])
  header.writeUInt32BE(payload.length, 3)
  return Buffer.concat([header, payload, Buffer.from([FRAME_END])])
}

const shortString = (value: string): Buffer =>
  Buffer.concat([Buffer.from([value.length]), Buffer.from(value)])

/**
 * What the broker sends when it runs low on memory or disk
 */
const blockedFrame = connectionFrame(60, shortString('low on memory'))
const unblockedFrame = connectionFrame(61, Buffer.alloc(0))

const closeFrame = (code: number, reason: string): Buffer =>
  connectionFrame(
    50,
    Buffer.concat([
      Buffer.from([code >> 8, code & 0xff]),
      shortString(reason),
      Buffer.alloc(4)
    ])
  )

/**
 * How the broker confirms a message, as the bytes of the AMQP class and method
 */
const CONFIRM = Buffer.from([0, 60, 0, 80])

const methodOf = (frame: Buffer): Buffer =>
  frame.subarray(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + CONFIRM.length)

/**
 * The replies of the broker that `closeWithReply` and `holdFrom` can wait for, as the bytes of their AMQP class and method
 */
export const REPLIES = {
  connectionOpened: Buffer.from([0, 10, 0, 41]),
  channelOpened: Buffer.from([0, 20, 0, 11]),
  prefetchSet: Buffer.from([0, 60, 0, 11]),
  queueDeclared: Buffer.from([0, 50, 0, 11]),
  queueBound: Buffer.from([0, 50, 0, 21]),
  consumerAccepted: Buffer.from([0, 60, 0, 21]),
  consumerCancelled: Buffer.from([0, 60, 0, 30]),
  cancelAccepted: Buffer.from([0, 60, 0, 31])
}

interface ProxiedConnection {
  client: Socket
  broker: Socket
  /**
   * Bytes from the client that are held back
   */
  held: Buffer[]
  /**
   * Bytes from the broker that are held back, or aren't a whole frame yet
   */
  heldReplies: Buffer[]
  partialReply: Buffer
  /**
   * The end of the last bytes from the client, in case a marker is split over two reads
   */
  tail: Buffer
  isEnding: boolean
}

/**
 * Stands between the transport and the broker, to lose, delay and hold back what they send each other at exact points,
 * and to send the transport what a broker in trouble would
 */
export class TcpProxy {
  /**
   * How many connections the transport has opened through it
   */
  connectionCount = 0
  /**
   * How many times it has lost a connection because of `poison`
   */
  poisonedCount = 0
  /**
   * How many bytes the transport has sent, held back or not
   */
  receivedBytes = 0
  /**
   * Holds back what the transport sends
   */
  holdRequests = false
  /**
   * Holds back what the broker sends
   */
  holdReplies = false
  /**
   * Closes new connections straight away, as if the broker were down
   */
  refuseConnections = false
  /**
   * How long each direction takes, in milliseconds
   */
  delay = 0
  /**
   * What to do when the transport sends something that contains `marker`, which never reaches the broker, and how long
   * the broker takes to close the connection
   */
  poison:
    | { marker: string; action: 'close' | 'drop'; closeDelay?: number }
    | undefined
  /**
   * Text to replace in what's sent to the broker, with as many bytes that aren't valid UTF-8. amqplib can't send those.
   */
  garble: string | undefined
  /**
   * Loses the broker's confirms, as if no queue answered it
   */
  loseConfirms = false

  /**
   * Closes the connection once the broker has sent this reply `after` times, in the same bytes as the last, as an
   * operator would with `rabbitmqctl close_connection`. It's reset once it has.
   */
  closeWithReply: { reply: Buffer; after: number } | undefined

  /**
   * Starts to hold back requests, or replies from this one on, once the broker sends this reply. It's reset once it has.
   */
  holdFrom: { reply: Buffer; hold: 'requests' | 'replies' } | undefined

  private readonly events = new EventEmitter()
  private readonly connections = new Set<ProxiedConnection>()
  private readonly target: URL
  private server: Server

  /**
   * @param connectionString the broker's connection string
   */
  constructor(connectionString: string) {
    this.target = new URL(connectionString)
  }

  /**
   * The connection string that goes through the proxy
   */
  get connectionString(): string {
    const { port } = this.server.address() as AddressInfo
    const url = new URL(this.target)
    url.hostname = '127.0.0.1'
    url.port = String(port)
    return url.toString()
  }

  async listen(): Promise<void> {
    this.server = createServer(client => this.accept(client))
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
  }

  /**
   * Resolves once the transport has sent something more
   */
  async nextRequest(): Promise<void> {
    await once(this.events, 'request')
  }

  /**
   * Resolves once it holds something back because of `holdFrom`
   */
  async holding(): Promise<void> {
    await once(this.events, 'holding')
  }

  /**
   * Whether it holds back a reply with a method, given as the bytes of its AMQP class and method
   */
  isReplyHeld(method: Buffer): boolean {
    return [...this.connections].some(({ heldReplies }) =>
      heldReplies.some(frames => frames.includes(method))
    )
  }

  /**
   * Forwards everything that was held back
   */
  release(): void {
    this.holdRequests = false
    this.holdReplies = false
    for (const connection of this.connections) {
      connection.held.splice(0).forEach(data => connection.broker.write(data))
      connection.heldReplies
        .splice(0)
        .forEach(data => connection.client.write(data))
      if (connection.client.destroyed) {
        this.connections.delete(connection)
        connection.broker.end()
      }
    }
  }

  /**
   * Drops every connection, and loses what was held back
   */
  drop(): void {
    for (const connection of [...this.connections]) {
      this.end(connection)
    }
  }

  /**
   * Closes every connection with an error, as the broker does when it can't read what it was sent
   */
  closeWithError(): void {
    this.inject(closeFrame(541, 'INTERNAL_ERROR'))
    this.connections.forEach(connection => (connection.isEnding = true))
  }

  /**
   * Tells the transport that the broker is low on memory, so it stops reading
   */
  block(): void {
    this.inject(blockedFrame)
  }

  unblock(): void {
    this.inject(unblockedFrame)
  }

  async close(): Promise<void> {
    this.drop()
    this.server.close()
    await once(this.server, 'close')
  }

  private accept(client: Socket): void {
    if (this.refuseConnections) {
      client.destroy()
      return
    }
    this.connectionCount++
    const broker = connect(
      Number(this.target.port || AMQP_PORT),
      this.target.hostname
    )
    const connection: ProxiedConnection = {
      client,
      broker,
      held: [],
      heldReplies: [],
      partialReply: Buffer.alloc(0),
      tail: Buffer.alloc(0),
      isEnding: false
    }
    this.connections.add(connection)
    for (const socket of [client, broker]) {
      socket.setNoDelay(true)
      socket.on('error', () => this.socketClosed(connection))
      socket.on('close', () => this.socketClosed(connection))
    }
    client.on('data', data => this.requestReceived(connection, data))
    broker.on('data', data => this.replyReceived(connection, data))
  }

  private requestReceived(connection: ProxiedConnection, data: Buffer): void {
    this.receivedBytes += data.length
    this.events.emit('request')
    if (connection.isEnding) {
      return
    }
    if (this.poison && this.hasMarker(connection, data, this.poison.marker)) {
      this.poisonedCount++
      if (this.poison.action === 'drop') {
        this.end(connection)
      } else {
        // The transport answers and then closes the socket itself
        connection.isEnding = true
        setTimeout(
          () => connection.client.write(closeFrame(541, 'INTERNAL_ERROR')),
          this.poison.closeDelay ?? 0
        )
      }
      return
    }
    if (this.garble) {
      let start = data.indexOf(this.garble)
      while (start >= 0) {
        data.fill(0xff, start, start + this.garble.length)
        start = data.indexOf(this.garble)
      }
    }
    if (this.holdRequests) {
      connection.held.push(data)
    } else {
      this.forward(connection.broker, data)
    }
  }

  private hasMarker(
    connection: ProxiedConnection,
    data: Buffer,
    marker: string
  ): boolean {
    const recent = Buffer.concat([connection.tail, data])
    connection.tail = recent.subarray(-(marker.length - 1))
    return recent.includes(marker)
  }

  /**
   * Forwards whole frames only, so that one can be injected at any time without splitting another
   */
  private replyReceived(connection: ProxiedConnection, data: Buffer): void {
    if (connection.isEnding) {
      return
    }
    const received = Buffer.concat([connection.partialReply, data])
    const forwarded: Buffer[] = []
    let end = 0
    while (received.length >= end + FRAME_HEADER_BYTES) {
      const next = end + FRAME_HEADER_BYTES + received.readUInt32BE(end + 3) + 1
      if (next > received.length) {
        break
      }
      if (this.isLastReply(received.subarray(end, next))) {
        connection.isEnding = true
        connection.client.write(
          Buffer.concat([
            received.subarray(0, next),
            closeFrame(320, 'CONNECTION_FORCED')
          ])
        )
        return
      }
      const frame = received.subarray(end, next)
      if (this.holdFrom?.reply.equals(methodOf(frame))) {
        this.holdRequests = this.holdFrom.hold === 'requests'
        this.holdReplies = this.holdFrom.hold === 'replies'
        this.holdFrom = undefined
        this.events.emit('holding')
      }
      if (!this.loseConfirms || !methodOf(frame).equals(CONFIRM)) {
        forwarded.push(frame)
      }
      end = next
    }
    connection.partialReply = received.subarray(end)
    const frames = Buffer.concat(forwarded)
    if (!frames.length) {
      return
    }
    if (this.holdReplies) {
      connection.heldReplies.push(frames)
    } else {
      this.forward(connection.client, frames)
    }
  }

  private isLastReply(frame: Buffer): boolean {
    const { closeWithReply } = this
    if (frame[0] !== 1 || !closeWithReply?.reply.equals(methodOf(frame))) {
      return false
    }
    closeWithReply.after--
    if (closeWithReply.after) {
      return false
    }
    this.closeWithReply = undefined
    return true
  }

  private forward(socket: Socket, data: Buffer): void {
    if (this.delay) {
      setTimeout(() => socket.write(data), this.delay)
    } else {
      socket.write(data)
    }
  }

  private inject(frame: Buffer): void {
    for (const { client } of this.connections) {
      client.write(frame)
    }
  }

  /**
   * What a closed socket had sent still arrives, so it's kept until it's released
   */
  private socketClosed(connection: ProxiedConnection): void {
    if (!connection.held.length || connection.broker.destroyed) {
      this.end(connection)
    }
  }

  private end(connection: ProxiedConnection): void {
    this.connections.delete(connection)
    connection.client.destroy()
    connection.broker.destroy()
  }
}
