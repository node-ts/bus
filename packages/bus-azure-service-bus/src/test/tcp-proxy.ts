import { AddressInfo, connect, createServer, Socket } from 'node:net'

/**
 * A TCP proxy whose connections a test can cut, as a network failure does
 */
export interface TcpProxy {
  port: number
  /**
   * Drops every open connection. New ones are still accepted.
   */
  cut(): void
  close(): Promise<void>
}

/**
 * Starts a proxy on a free port
 * @param host the host to connect to
 * @param port the port to connect to
 */
export const startTcpProxy = async (
  host: string,
  port: number
): Promise<TcpProxy> => {
  const clients = new Set<Socket>()
  const cut = () => clients.forEach(client => client.destroy())
  const server = createServer(client => {
    const upstream = connect(port, host)
    clients.add(client)
    client.pipe(upstream).pipe(client)
    const drop = () => {
      client.destroy()
      upstream.destroy()
      clients.delete(client)
    }
    ;[client, upstream].forEach(socket =>
      socket.on('error', drop).on('close', drop)
    )
  })
  await new Promise<void>(resolve =>
    server.listen(0, '127.0.0.1', () => resolve())
  )
  return {
    port: (server.address() as AddressInfo).port,
    cut,
    close: async () => {
      cut()
      await new Promise(resolve => server.close(resolve))
    }
  }
}
