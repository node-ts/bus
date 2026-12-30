import { HandlerInvocationContext } from './handler-invocation-context'
import { IncomingContext } from './incoming-context'
import { Middleware } from './middleware'
import { OutgoingContext } from './outgoing-context'

/**
 * Middleware for one or more of the bus' stages, registered with `Bus.configure().withMiddleware()`. Within each
 * stage, middleware runs in the order it was registered, with the first registered outermost.
 *
 * A plugin that keeps state should be a function that returns a new `BusMiddleware`, called once for each bus.
 * @example
 * const timing: BusMiddleware = {
 *   incoming: async (context, next) => {
 *     const started = Date.now()
 *     await next()
 *     console.log(`${context.message.$name} handled in ${Date.now() - started}ms`)
 *   },
 *   outgoing: async (context, next) => {
 *     context.attributes.attributes.sentFrom = 'orders-service'
 *     await next()
 *   }
 * }
 *
 * Bus.configure().withMiddleware(timing)
 */
export interface BusMiddleware {
  /**
   * Wraps the handling of each received message, around all of its handlers.
   *
   * Not calling `next()` skips the handlers, and the message is deleted. A throw, or an error let through from
   * `next()`, hands the message to the recoverability policy to retry or dead-letter; catching it without rethrowing
   * marks the message handled.
   */
  incoming?: Middleware<IncomingContext> | undefined

  /**
   * Wraps each call of a handler or workflow handler, inside the outbox the message's handlers share. For a workflow,
   * that's loading the state and calling the handler. The state it returns is saved with the outbox, once every
   * handler of the message resolves.
   *
   * Not calling `next()` skips that handler, which counts as succeeded. A throw fails the message, as when a handler
   * throws: what every handler sent and saved is dropped, and the recoverability policy retries or dead-letters it.
   */
  handler?: Middleware<HandlerInvocationContext> | undefined

  /**
   * Wraps each `send()` and `publish()`. It runs when they're called, before the message is buffered in a handler's
   * outbox, so it isn't run again when the outbox is flushed.
   *
   * Not calling `next()` drops the message. A throw rejects the `send()` or `publish()`, and nothing is buffered.
   */
  outgoing?: Middleware<OutgoingContext> | undefined

  /**
   * Starts what the bus then does by itself until it's stopped: reading messages, sending stored ones, and sending those of
   * its schedules. It's called whenever `start()` is, and has to call `run` once, straight away, and return what that returns.
   *
   * All of it runs in the async context that `run` is called in, which is that of `start()` otherwise. Use it to leave out
   * context that belongs to starting the application rather than to each message, such as an active tracing span.
   * @param run starts the bus' own work
   * @returns what `run` returned
   * @example
   * const withoutStartupRequest: BusMiddleware = {
   *   background: run => requestContext.exit(run)
   * }
   */
  background?: (<T>(run: () => T) => T) | undefined
}

/**
 * The name of a middleware stage
 */
export type MiddlewareStage = Exclude<keyof BusMiddleware, 'background'>
