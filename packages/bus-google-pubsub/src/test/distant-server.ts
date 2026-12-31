import { ServerAddress } from '@node-ts/bus-test'
import { once } from 'node:events'
import { AddressInfo, connect, createServer, Server, Socket } from 'node:net'

/**
 * Stands between a transport and the emulator, and takes a while to pass on what they send, as if the emulator were as far away
 * as Google
 */
export class DistantServer {
  private readonly sockets = new Set<Socket>()
  private server: Server

  /**
   * @param target where the emulator listens
   * @param delayMs how long each way takes
   */
  constructor(
    private readonly target: ServerAddress,
    private readonly delayMs: number
  ) {}

  async listen(): Promise<ServerAddress> {
    this.server = createServer(client => {
      const upstream = connect(this.target)
      this.forward(client, upstream)
      this.forward(upstream, client)
    })
    this.server.listen(0, '127.0.0.1')
    await once(this.server, 'listening')
    const { port } = this.server.address() as AddressInfo
    return { host: '127.0.0.1', port }
  }

  async close(): Promise<void> {
    this.sockets.forEach(socket => socket.destroy())
    this.server.close()
    await once(this.server, 'close')
  }

  private forward(from: Socket, to: Socket): void {
    this.sockets.add(from)
    from.setNoDelay()
    from.on('data', data => {
      setTimeout(() => to.write(data), this.delayMs)
    })
    from.on('error', () => from.destroy())
    from.on('close', () => {
      this.sockets.delete(from)
      setTimeout(() => to.destroy(), this.delayMs)
    })
  }
}
