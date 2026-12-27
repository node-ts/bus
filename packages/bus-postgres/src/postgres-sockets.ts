import { Milliseconds } from '@node-ts/bus-core'
import { Socket } from 'node:net'
import { Duplex } from 'node:stream'
import { PoolConfig } from 'pg'

/**
 * How long the database gets to close a connection that was ended. Nothing waits for an answer on it by then.
 */
const CLOSE_TIMEOUT_MS: Milliseconds = 1_000

/**
 * The sockets of the connections an adapter makes, so that it can close them when the database doesn't answer. Ending a
 * connection or pool waits for it.
 */
export class PostgresSockets {
  private readonly sockets = new Set<Duplex>()
  private isDestroyed = false

  /**
   * Adds what tracks the sockets to connection settings
   * @param settings the settings, whose own `stream` is still used
   */
  track<TSettings extends PoolConfig>(settings: TSettings): TSettings {
    return {
      ...settings,
      stream: () => {
        const socket = settings.stream?.() ?? new Socket()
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
