import { WorkInProgress } from '../service-bus/work-in-progress'
import { AsyncLocalStorage } from '../util/node-builtins'
import { BusMiddleware, MiddlewareStage } from './bus-middleware'
import { MiddlewareNextCalledTwice, MiddlewareRunNotCalled } from './error'
import { HandlerInvocationContext } from './handler-invocation-context'
import { IncomingContext } from './incoming-context'
import { Middleware } from './middleware'
import { OutgoingContext } from './outgoing-context'

/**
 * What `next()` returns: a promise that knows whether the middleware did anything with it, such as await it
 */
class NextPromise extends Promise<void> {
  isUsed = false

  // Promises derived from it are plain ones
  static get [Symbol.species](): PromiseConstructor {
    return Promise
  }

  // Also called by await, catch(), finally() and Promise.all()
  then<TResult = void, TError = never>(
    onFulfilled?: ((value: void) => TResult | PromiseLike<TResult>) | null,
    onRejected?: ((reason: unknown) => TError | PromiseLike<TError>) | null
  ): Promise<TResult | TError> {
    this.isUsed = true
    return super.then(onFulfilled, onRejected)
  }
}

/**
 * Runs `middlewares` in order around `terminal`, the step the stage wraps, with the first outermost. Each counts as the
 * user's code, other than while it waits for `next()`.
 */
const runMiddleware = async <TContext>(
  workInProgress: WorkInProgress,
  stage: MiddlewareStage,
  middlewares: Middleware<TContext>[],
  context: TContext,
  terminal: () => Promise<void>
): Promise<void> => {
  const dispatch = async (index: number): Promise<void> => {
    if (index === middlewares.length) {
      return terminal()
    }
    let rest: NextPromise | undefined
    // Not async, which would return a plain promise instead
    const next = (): Promise<void> => {
      if (rest) {
        return Promise.reject(new MiddlewareNextCalledTwice(stage))
      }
      rest = new NextPromise(resolve =>
        resolve(workInProgress.runBusWork(async () => dispatch(index + 1)))
      )
      // A middleware may do other work before it awaits next(). If next() rejects meanwhile, such as for a message the
      // transport refuses, the rejection would be reported as unhandled and end the process. It still sees the rejection.
      rest.catch(() => undefined)
      rest.isUsed = false
      return rest
    }
    await workInProgress.runUserCode(async () =>
      middlewares[index](context, next)
    )
    // The middleware ignored next(), so nothing else would report its error
    if (rest && !rest.isUsed) {
      await rest
    }
  }
  return dispatch(0)
}

/**
 * The middleware chains of one bus, built from what was passed to `withMiddleware()`. Internal, and never shared
 * between buses.
 */
export class MiddlewarePipeline {
  private readonly incoming: Middleware<IncomingContext>[]
  private readonly handler: Middleware<HandlerInvocationContext>[]
  private readonly outgoing: Middleware<OutgoingContext>[]
  private readonly background: NonNullable<BusMiddleware['background']>[]

  /**
   * @param workInProgress what the bus is doing, which its middleware is counted in
   * @param middleware the middleware of the bus, in the order it was registered
   */
  constructor(
    private readonly workInProgress: WorkInProgress,
    middleware: BusMiddleware[] = []
  ) {
    this.incoming = middleware.flatMap(m => (m.incoming ? [m.incoming] : []))
    this.handler = middleware.flatMap(m => (m.handler ? [m.handler] : []))
    this.outgoing = middleware.flatMap(m => (m.outgoing ? [m.outgoing] : []))
    this.background = middleware.flatMap(m =>
      m.background ? [m.background] : []
    )
  }

  /**
   * Runs the incoming middleware around dispatching a received message to its handlers
   * @param context the context of the received message
   * @param dispatch dispatches the message to its handlers
   */
  async runIncoming(
    context: IncomingContext,
    dispatch: () => Promise<void>
  ): Promise<void> {
    return runMiddleware(
      this.workInProgress,
      'incoming',
      this.incoming,
      context,
      dispatch
    )
  }

  /**
   * Asks the background functions of the middleware which async context the bus should do its own work in. They're only given
   * something that notes the context, so nothing has been started if one of them fails.
   * @returns runs a function in that context
   * @throws MiddlewareRunNotCalled if one returned without calling `run()`
   * @throws what one of them throws
   */
  enterBackground(): <T>(work: () => T) => T {
    let runInBackground: (<T>(work: () => T) => T) | undefined
    this.background.reduceRight<() => void>(
      (inner, background) => () => background(inner),
      () => {
        runInBackground = AsyncLocalStorage.snapshot()
      }
    )()
    if (!runInBackground) {
      throw new MiddlewareRunNotCalled()
    }
    return runInBackground
  }

  /**
   * Runs the handler middleware around one call of a handler
   * @param context the context of the handler call
   * @param invoke calls the handler
   */
  async runHandler(
    context: HandlerInvocationContext,
    invoke: () => Promise<void>
  ): Promise<void> {
    return runMiddleware(
      this.workInProgress,
      'handler',
      this.handler,
      context,
      invoke
    )
  }

  /**
   * Runs the outgoing middleware around buffering or dispatching an outgoing message
   * @param context the context of the outgoing message
   * @param dispatch buffers the message in the outbox of the message being handled, or sends it to the transport
   */
  async runOutgoing(
    context: OutgoingContext,
    dispatch: () => Promise<void>
  ): Promise<void> {
    return runMiddleware(
      this.workInProgress,
      'outgoing',
      this.outgoing,
      context,
      dispatch
    )
  }
}
