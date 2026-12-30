/**
 * The `reason` of `ctx.signal` when the time that `withShutdownTimeout()` gives the bus to stop is nearly up
 */
export class BusShuttingDown extends Error {
  readonly help =
    'Stop, by throwing or returning, so that the message is settled before the bus stops waiting. If it fails now, it goes back to the queue without counting a failed attempt where the transport can do that.'

  constructor() {
    super('The bus is shutting down, and stops waiting for its handlers soon')

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
