import { Milliseconds } from '@node-ts/bus-core'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { PoolConfig } from 'pg'

/**
 * How long the database gets to close a connection that was ended. Nothing waits for an answer on it by then.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 1_000

/**
 * How long a connection is silent before TCP keepalive checks that the database's host still knows it. Without a delay,
 * it's the system's, which is two hours on most.
 */
const KEEP_ALIVE_DELAY_MS: Milliseconds = 10_000

/**
 * The sockets of the connections an adapter makes, so that it can close them when the database doesn't answer. Ending a
 * connection or pool waits for it.
 */
export class PostgresSockets {
  private readonly sockets = new Set<Duplex>()
  private isDestroyed = false

  /**
   * Adds what tracks the sockets to connection settings, and TCP keepalive. Without it, a query whose server is gone or
   * replaced can wait for an answer forever.
   * @param settings the settings, whose own `stream`, `keepAlive` and `keepAliveInitialDelayMillis` are still used
   */
  track<TSettings extends PoolConfig>(settings: TSettings): TSettings {
    return {
      ...settings,
      keepAlive: settings.keepAlive ?? true,
      keepAliveInitialDelayMillis:
        settings.keepAliveInitialDelayMillis ?? KEEP_ALIVE_DELAY_MS,
      stream: () => {
        const socket: Duplex & Partial<Pick<Socket, 'setKeepAlive'>> =
          settings.stream?.() ?? new Socket()
        // pg calls it, and an application's own stream may not have it
        socket.setKeepAlive ??= () => socket as Socket
        this.sockets.add(socket)
        socket.once('close', () => this.sockets.delete(socket))
        if (this.isDestroyed) {
          // After pg calls connect() on it, which would make a destroyed socket usable again
          process.nextTick(() => socket.destroy())
        }
        return socket
      }
    }
  }

  /**
   * Waits for the database to close the connections that were ended, or closes them if it doesn't. A pool only says that it
   * has ended them, and an open one keeps the process running.
   */
  async closed(): Promise<void> {
    const timeout = setTimeout(() => this.destroy(), CLOSE_TIMEOUT_MS)
    try {
      await Promise.all(
        [...this.sockets].map(
          async socket =>
            new Promise(resolve => {
              socket.once('close', resolve)
            })
        )
      )
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Closes every connection at once, so whatever waits on one rejects. None can be made after it.
   */
  destroy(): void {
    this.isDestroyed = true
    this.sockets.forEach(socket => socket.destroy())
  }
}
