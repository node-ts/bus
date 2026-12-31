import { Command, Event } from '@node-ts/bus-messages'
import { SendOptions } from '../outgoing-message'

/**
 * Sends commands and publishes events. `BusInstance` implements it, and so does the `HandlerContext` that's
 * passed to every handler, so code that only needs to send messages can depend on this interface and be given
 * either one, or a fake in a test, such as the recording one from `handlerContext()`.
 * @example
 * const placeOrder = async (sender: BusSender, orderId: string) =>
 *   sender.send(PlaceOrder({ orderId }))
 *
 * // In production
 * await placeOrder(bus, '1')
 * // In a test
 * const ctx = handlerContext()
 * await placeOrder(ctx, '1')
 * deepStrictEqual(ctx.sent, [{ message: PlaceOrder({ orderId: '1' }), options: {} }])
 */
export interface BusSender {
  /**
   * Sends a command to the transport. Inside a handler, the command is buffered and only sent once every handler
   * of the message resolves, and is dropped if any of them fails. A command the transport refuses then fails the
   * message, rather than rejecting.
   * @param command The command to send
   * @param options Attributes to attach to the outgoing message, and when to send it. The `correlationId` and
   * `stickyAttributes` of the message being handled are added when sent from a handler. A new `messageId` and
   * `sentAt` are set unless given. With `deliverAfter` or `deliverAt`, the command is stored in the bus'
   * persistence and sent once it's due.
   * @throws DelayedDeliveryNotSupported if `deliverAfter` or `deliverAt` is given and the bus' persistence can't
   * store messages to send later
   * @throws InvalidDeliveryOptions if `deliverAfter` or `deliverAt` isn't a usable time, or both are given
   * @throws MessageNameMismatch if the static `NAME` of the message's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @throws MessageNotSendable if the transport's broker would refuse the message, and it's sent outside a handler and
   * the work of a `transaction()`
   * @example
   * await bus.send(ChargeCard({ orderId }), { deliverAfter: 30_000 })
   */
  send<TCommand extends Command>(
    command: TCommand,
    options?: SendOptions
  ): Promise<void>

  /**
   * Publishes an event to the transport. Inside a handler, the event is buffered and only published once every
   * handler of the message resolves, and is dropped if any of them fails. An event the transport refuses then fails
   * the message, rather than rejecting.
   * @param event The event to publish
   * @param options Attributes to attach to the outgoing message, and when to publish it. The `correlationId` and
   * `stickyAttributes` of the message being handled are added when published from a handler. A new `messageId` and
   * `sentAt` are set unless given. With `deliverAfter` or `deliverAt`, the event is stored in the bus' persistence
   * and published once it's due.
   * @throws DelayedDeliveryNotSupported if `deliverAfter` or `deliverAt` is given and the bus' persistence can't
   * store messages to send later
   * @throws InvalidDeliveryOptions if `deliverAfter` or `deliverAt` isn't a usable time, or both are given
   * @throws MessageNameMismatch if the static `NAME` of the message's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @throws MessageNotSendable if the transport's broker would refuse the message, and it's sent outside a handler and
   * the work of a `transaction()`
   * @example
   * await bus.publish(TrialEnded({ accountId }), { deliverAt: trialEndsAt })
   */
  publish<TEvent extends Event>(
    event: TEvent,
    options?: SendOptions
  ): Promise<void>
}
