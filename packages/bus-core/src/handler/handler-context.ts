import { Message, MessageAttributesInput } from '@node-ts/bus-messages'
import type { TelemetryFields } from '../wide-events'
import { BusSender } from './bus-sender'

/**
 * Passed to every handler and workflow handler as the context of the message being handled. It's bound to the
 * bus that received the message, so a handler can send, publish, fail or return the message without capturing
 * the bus in a closure or resolving it from a container.
 *
 * `send` and `publish` behave like `bus.send` and `bus.publish` inside a handler: messages are buffered until every
 * handler of the message resolves and dropped if any fails, and they carry the `correlationId` and
 * `stickyAttributes` of the message being handled. Inside a workflow handler they also carry the workflow id, so
 * replies route back to the same workflow instance. `reply` sends a message straight back to the endpoint that sent
 * the message being handled, the same way.
 *
 * If the transport refuses a message because of what's in it, such as a sticky attribute it was sent with, the call
 * doesn't reject. Once every handler has finished, the message being handled fails with the transport's error, and
 * nothing is sent. A handler can't catch that error.
 *
 * It's an interface so a handler can be unit tested by calling it with a fake. Get that from `handlerContext()`, or
 * `workflowContext()` for a workflow, which stay compatible: a minor version can add members here, and an object of your
 * own would then lack them.
 * @example
 * const placeOrderHandler = handlerFor(PlaceOrder, async (message, _attributes, ctx) => {
 *   await ctx.publish(OrderPlaced({ orderId: message.orderId }))
 * })
 *
 * // In a test
 * const ctx = handlerContext()
 * await placeOrderHandler.messageHandler(PlaceOrder({ orderId: '1' }), messageAttributes(), ctx)
 * deepStrictEqual(ctx.published, [{ message: OrderPlaced({ orderId: '1' }), options: {} }])
 */
export interface HandlerContext extends BusSender {
  /**
   * The correlation id of the message being handled, which is also put on every message sent or published from
   * this context. `undefined` only when a message from outside the bus arrived without one.
   */
  readonly correlationId: string | undefined

  /**
   * Tells the handler to stop what it's doing, such as by passing it to `fetch()`. Every handler and middleware of the
   * delivery shares it. It's aborted once, with one of these as its `reason`:
   *
   * - `MessageLeaseEnded`: the message is, or is about to be, delivered again. A lease is renewed for as long as
   *   `withMaxLeaseRenewal()` allows. It's never the reason on a transport without `leaseMs`, or with a `Receiver`.
   * - `BusShuttingDown`: the time set with `withShutdownTimeout()` is nearly up. If the message fails after this, it goes
   *   back to the queue without the recoverability policy being asked.
   *
   * `stop()` doesn't abort it, and neither does another handler that fails. A handler that ignores it runs on, and its
   * work is kept as usual if it finishes before `dispose()` gives up on it.
   *
   * It's always there on a bus and in the fakes. It's only optional so that a context of your own still compiles.
   * @example
   * const importHandler = handlerFor(ImportFile, async ({ url }, _attributes, ctx) => {
   *   const response = await fetch(url, { signal: ctx.signal ?? null })
   *   await saveRows(response)
   * })
   */
  readonly signal?: AbortSignal | undefined

  /**
   * Replies to the message being handled, by sending `message` straight to the queue of the endpoint that sent it,
   * which is its return address (`replyTo` attribute). The reply isn't delivered through a subscription, so no other
   * endpoint receives it, even one that handles the same message type. The requester still needs a handler for it,
   * and its transport still subscribes its queue to every type it handles, as usual.
   *
   * The reply can be a command or an event. It carries the `correlationId` and `stickyAttributes` of the message
   * being handled as they arrived, so a reply from a workflow handler carries the requester's `workflowId`, not its
   * own, and the requesting workflow's default mapping finds it. Like a send, it runs the outgoing middleware, is
   * buffered until the message's handlers resolve, and is dropped if any of them fails.
   *
   * The sender of the message being handled chose its return address. If there's none, such as for one sent by a
   * send-only bus or a service that isn't on @node-ts/bus, or the transport doesn't send to addresses like it, `reply`
   * doesn't reject. The message fails with `ReturnAddressMissing` or `ReturnAddressInvalid` once its handlers finish. In
   * incoming middleware, `reply` rejects with the error.
   * @param message The command or event to reply with
   * @param messageAttributes Attributes to attach to the reply. Given values replace the inherited ones, and
   * `stickyAttributes` are merged over those of the message being handled. A new `messageId` and `sentAt` are set
   * unless given.
   * @throws ReplyOutsideHandlingContext if it's called outside the handling of this message, such as after its
   * handler resolved
   * @throws TransportReplyNotSupported if the bus' transport doesn't implement `sendToAddress`
   * @throws MessageNameMismatch if the static `NAME` of the reply's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @example
   * const checkCreditHandler = handlerFor(CheckCredit, async (request, _attributes, ctx) => {
   *   await ctx.reply(CreditChecked({ orderId: request.orderId, approved: true }))
   * })
   */
  reply<TMessage extends Message>(
    message: TMessage,
    messageAttributes?: MessageAttributesInput
  ): Promise<void>

  /**
   * The persistence transaction the message is handled in, on a bus configured with `withOutbox()`. Every handler of
   * the message shares it, and it's committed with their workflow state and the messages they send once they all
   * resolve, or rolled back if any fails. It's `unknown` because each persistence has its own kind: read it with the
   * persistence's accessor, such as `postgresTransaction(ctx)` from `@node-ts/bus-postgres`, to save your own data in
   * the same transaction. `undefined` without `withOutbox()`, and in incoming middleware, which runs outside it.
   */
  readonly transaction?: unknown

  /**
   * Adds fields to what's reported about the message being handled once it's settled: its wide event on a bus with
   * `withWideEvents()`, and its process span with `openTelemetry()` from `@node-ts/bus-opentelemetry`. They're reported even if
   * the message then fails. Every handler and middleware of the message shares them, and a name that's added again gets the
   * later value.
   *
   * It does nothing when neither is used. It never throws, so it can't fail the message. There can be 50 fields, whose text is
   * cut off after 1,000 characters.
   *
   * It's always there on a bus and in the fakes. It's only optional so that a context of your own still compiles.
   * @param fields the fields by name. They leave the service with your logs or traces, so don't add personal data that
   * mustn't.
   * @example
   * const placeOrderHandler = handlerFor(PlaceOrder, async ({ customerId, items }, _attributes, ctx) => {
   *   ctx.addTelemetryFields?.({ customerId, numItems: items.length })
   * })
   */
  addTelemetryFields?(fields: TelemetryFields): void

  /**
   * Moves the message being handled to the dead letter queue once handling finishes, without retrying it, even if a
   * handler then throws. The recoverability policy isn't consulted. The handler keeps running, so it should usually
   * return after calling this. The messages it sends are dropped, and a workflow handler's state changes aren't
   * saved, as when it throws.
   */
  failMessage(): Promise<void>

  /**
   * Returns the message being handled to the queue once handling finishes, so that it's retried, without failing
   * the handler. The recoverability policy decides the delay, and counts it as a failed attempt, so the message is
   * dead-lettered once it runs out of attempts. The messages the handler sends are dropped, and a workflow handler's
   * state changes aren't saved, since the message will be handled again. When the message came from a `Receiver`,
   * it's reported to the receiver host as failed so the host doesn't delete it.
   */
  returnMessage(): Promise<void>
}
