import { createConnection, createServer, Server, Socket } from 'node:net'

/**
 * A proxy in front of NATS that records the subjects a client publishes and subscribes to, so that a test can check them
 * against the permissions that the transport asks for. A server only enforces those that are in its configuration file.
 */
export class RecordingProxy {
  readonly published = new Set<string>()
  readonly subscribed = new Set<string>()
  private readonly server: Server
  private readonly sockets = new Set<Socket>()

  /**
   * @param target where NATS listens
   */
  constructor(private readonly target: { host: string; port: number }) {
    this.server = createServer(client => this.connect(client))
  }

  /**
   * Starts listening on a free port of 127.0.0.1
   * @returns the address to connect to
   */
  async listen(): Promise<string> {
    await new Promise<void>(resolve =>
      this.server.listen(0, '127.0.0.1', resolve)
    )
    const address = this.server.address()
    return typeof address === 'object' && address
      ? `127.0.0.1:${address.port}`
      : ''
  }

  /**
   * Closes every connection and stops listening
   */
  async close(): Promise<void> {
    this.sockets.forEach(socket => socket.destroy())
    await new Promise<void>(resolve => this.server.close(() => resolve()))
  }

  private connect(client: Socket): void {
    const upstream = createConnection(this.target)
    let unread = Buffer.alloc(0)
    client.on('data', data => {
      unread = this.record(Buffer.concat([unread, data]))
      upstream.write(data)
    })
    upstream.on('data', data => client.write(data))
    for (const [socket, other] of [
      [client, upstream],
      [upstream, client]
    ]) {
      this.sockets.add(socket)
      socket.on('error', () => undefined)
      socket.on('close', () => {
        this.sockets.delete(socket)
        other.destroy()
      })
    }
  }

  /**
   * Reads the commands that have arrived whole
   * @returns the rest
   */
  private record(buffer: Buffer): Buffer<ArrayBuffer> {
    let rest = Buffer.from(buffer)
    while (true) {
      const end = rest.indexOf('\r\n')
      if (end < 0) {
        return rest
      }
      const [command, subject, ...others] = rest
        .toString('latin1', 0, end)
        .split(' ')
      let next = end + 2
      if (command === 'PUB' || command === 'HPUB') {
        next += Number(others.at(-1)) + 2
        if (rest.length < next) {
          return rest
        }
        this.published.add(subject)
      } else if (command === 'SUB') {
        this.subscribed.add(subject)
      }
      rest = rest.subarray(next)
    }
  }
}
