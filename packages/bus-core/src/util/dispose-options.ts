/**
 * What a transport or persistence is given when the bus closes it
 */
export interface DisposeOptions {
  /**
   * Aborted once the bus' time to close is up, which may be before `dispose()` is called. Destroy every connection then,
   * including one that's being made, so that whatever still waits on them rejects. Until then, close them cleanly.
   * `closeOrDestroy()` does both.
   */
  signal: AbortSignal
}
