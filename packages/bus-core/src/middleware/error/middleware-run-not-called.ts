/**
 * Thrown by `bus.start()` when the `background` function of a middleware returns without having called `run()`, so the bus
 * doesn't know what to run its own work in. The bus isn't started.
 */
export class MiddlewareRunNotCalled extends Error {
  readonly help: string

  constructor() {
    super(
      'The background function of a middleware returned without calling run(), so the bus was not started'
    )
    this.help =
      'Call run() in the background function of each middleware given to withMiddleware(), before it returns and not after an await, such as `background: run => requestContext.exit(run)`. Leave background out if the middleware does not need it.'

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
