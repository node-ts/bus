/**
 * What a transport or persistence knows of its connection, without asking the broker or database. It never holds a host,
 * user, queue, endpoint or message name, or the text of an error, since an application may show it to anyone.
 */
export interface ConnectionHealth {
  /**
   * - `up`: it answered last time.
   * - `down`: it doesn't work, and the adapter goes on trying until it does.
   * - `failed`: the adapter gave up for good, so that only a new process helps. Only a transport can.
   * - `unknown`: there's nothing to go by, such as before the bus is started, or with an adapter that doesn't say.
   */
  readonly status: 'up' | 'down' | 'failed' | 'unknown'

  /**
   * When it went down
   */
  readonly since?: Date | undefined

  /**
   * When it last answered, where the adapter knows
   */
  readonly answeredAt?: Date | undefined

  /**
   * What's wrong, in a fixed text
   */
  readonly reason?: string | undefined

  /**
   * The code of the last error, such as `ECONNREFUSED`, or its name if it has none
   */
  readonly code?: string | undefined
}
