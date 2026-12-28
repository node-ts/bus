import { EventEmitter, once } from 'node:events'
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
  /**
   * Drops every open connection, and new ones too, until `restore()`
   */
  takeDown(): void
  restore(): void
  /**
   * Keeps every connection open, and accepts new ones, but passes nothing on until `resume()`
   */
  stall(): void
  resume(): void
  /**
   * Resolves once no connection is open
   */
  allClosed(): Promise<void>
  /**
   * Resolves once another connection is made
   */
  nextConnection(): Promise<void>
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
  const sockets = new Set<Socket>()
  const events = new EventEmitter()
  const cut = () => clients.forEach(client => client.destroy())
  let isDown = false
  let isStalled = false
  const server = createServer(client => {
    events.emit('connected')
    if (isDown) {
      client.destroy()
      return
    }
    const upstream = connect(port, host)
    clients.add(client)
    client.pipe(upstream).pipe(client)
    ;[client, upstream].forEach(socket => {
      sockets.add(socket)
      if (isStalled) {
        socket.pause()
      }
    })
    const drop = () => {
      client.destroy()
      upstream.destroy()
      clients.delete(client)
      sockets.delete(client)
      sockets.delete(upstream)
      events.emit('closed')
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
    takeDown: () => {
      isDown = true
      cut()
    },
    restore: () => {
      isDown = false
    },
    stall: () => {
      isStalled = true
      sockets.forEach(socket => socket.pause())
    },
    resume: () => {
      isStalled = false
      sockets.forEach(socket => socket.resume())
    },
    allClosed: async () => {
      while (clients.size) {
        await once(events, 'closed')
      }
    },
    nextConnection: async () => {
      await once(events, 'connected')
    },
    close: async () => {
      cut()
      await new Promise(resolve => server.close(resolve))
    }
  }
}
