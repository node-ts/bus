import type { MongoClient } from 'mongodb'
import { AsyncLocalStorage } from 'node:async_hooks'
import { subscribe, unsubscribe } from 'node:diagnostics_channel'
import type { Socket } from 'node:net'

/**
 * Where Node.js publishes every socket that a client in this process opens, as it's opened
 */
const SOCKET_CHANNEL = 'net.client.socket'

/**
 * The sockets of a client. The driver only knows a connection once MongoDB has answered its handshake. Until then it can't
 * close it, and waits for that for `connectTimeoutMS` (30 seconds by default), which keeps the process running.
 */
export class ClientSockets {
  private readonly open = new Set<Socket>()
  /**
   * Set in what the driver starts when it begins to stream heartbeats: a timer that opens a connection to measure latency
   */
  private readonly isHeartbeat = new AsyncLocalStorage<boolean>()
  private isConnecting = false

  constructor(client: MongoClient) {
    client.on('connectionCreated', () => this.expectSocket())
    client.on('serverHeartbeatStarted', ({ awaited }) => {
      this.expectSocket()
      if (awaited) {
        this.isHeartbeat.enterWith(true)
      }
    })
    subscribe(SOCKET_CHANNEL, this.onSocket)
  }

  /**
   * Destroys those that are left, once the client is closed
   */
  destroy(): void {
    unsubscribe(SOCKET_CHANNEL, this.onSocket)
    this.open.forEach(socket => socket.destroy())
  }

  /**
   * Has a socket that's opened before anything else can run taken for the client's, as the driver opens one right after
   * these events
   */
  private expectSocket(): void {
    this.isConnecting = true
    queueMicrotask(() => (this.isConnecting = false))
  }

  private readonly onSocket = (message: unknown): void => {
    if (this.isConnecting || this.isHeartbeat.getStore()) {
      const { socket } = message as { socket: Socket }
      this.open.add(socket)
      socket.once('close', () => this.open.delete(socket))
    }
  }
}
