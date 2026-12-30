import { once } from 'node:events'
import {
  AddressInfo,
  connect,
  createServer,
  Server,
  Socket,
  TcpNetConnectOpts
} from 'node:net'

/**
 * Where a server listens
 */
export type ServerAddress = Required<Pick<TcpNetConnectOpts, 'host'>> & {
  port: number
}

/**
 * How often to check that a client closed its connection
 */
const CLOSE_CHECK_INTERVAL_MS = 20

/**
 * Stands between a transport and its broker, and can go down or stop answering as a broker might. It doesn't know the
 * protocol, so it works for any that uses TCP.
 */
export class UnreliableServer {
  /**
   * What happens to connections: they reach the broker, are closed at once, or are accepted and never answered. A
   * connection that's open when it's `frozen` isn't answered any more either.
   */
  mode: 'up' | 'down' | 'frozen' = 'up'
  private readonly clients = new Set<Socket>()
  private readonly upstreams = new Set<Socket>()
  private server: Server

  /**
   * @param target where the broker listens
   */
  constructor(private readonly target: ServerAddress) {}

  async listen(): Promise<ServerAddress> {
    // Otherwise it would answer a client that ends its connection, which a frozen server doesn't do
    this.server = createServer({ allowHalfOpen: true }, client =>
      this.accept(client)
    )
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    const { port } = this.server.address() as AddressInfo
    return { host: '127.0.0.1', port }
  }

  /**
   * Resolves once the transport has connected
   */
  async connected(): Promise<void> {
    if (!this.clients.size) {
      await once(this.server, 'connection')
    }
  }

  /**
   * Resolves once the transport has closed every connection to it, both ways. One that it only ended, and that waits for
   * the server to end it too, still counts, as it would keep a process running.
   */
  async allClosed(): Promise<void> {
    await Promise.all(
      [...this.clients].map(async client => {
        if (!client.readableEnded) {
          await Promise.race([once(client, 'end'), once(client, 'close')])
        }
        // Only a client that has closed it refuses what it's sent
        while (!client.destroyed) {
          client.write('\n')
          await new Promise(resolve =>
            setTimeout(resolve, CLOSE_CHECK_INTERVAL_MS)
          )
        }
      })
    )
  }

  /**
   * Drops every connection, as when the broker is stopped
   */
  drop(): void {
    for (const socket of [...this.clients, ...this.upstreams]) {
      socket.destroy()
    }
  }

  /**
   * Drops every connection, and stops listening if it was
   */
  async close(): Promise<void> {
    this.drop()
    if (this.server.listening) {
      this.server.close()
      await once(this.server, 'close')
    }
  }

  private accept(client: Socket): void {
    if (this.mode === 'down') {
      client.destroy()
      return
    }
    this.track(client, this.clients)
    if (this.mode === 'frozen') {
      client.resume()
      return
    }
    const upstream = connect({ ...this.target, allowHalfOpen: true })
    this.track(upstream, this.upstreams)
    this.forward(client, upstream)
    this.forward(upstream, client)
  }

  private track(socket: Socket, sockets: Set<Socket>): void {
    sockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.on('close', () => sockets.delete(socket))
  }

  private forward(from: Socket, to: Socket): void {
    const unlessFrozen = (action: () => void) => () => {
      if (this.mode !== 'frozen') {
        action()
      }
    }
    from.on('data', data => unlessFrozen(() => to.write(data))())
    from.on(
      'end',
      unlessFrozen(() => to.end())
    )
    from.on(
      'close',
      unlessFrozen(() => to.destroy())
    )
  }
}
