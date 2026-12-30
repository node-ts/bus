import {
  Command,
  Event,
  Message,
  MessageAttributes,
  MessageAttributesInput
} from '@node-ts/bus-messages'
import {
  DelayedReplyNotSupported,
  ReplyOutsideHandlingContext,
  ReturnAddressMissing
} from '../error'
import { Logger } from '../logger'
import { MessageHandlingContext } from '../message-handling-context'
import { OutgoingContext, OutgoingMessageDropReason } from '../middleware'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { OutboxState } from '../outbox/outbox'
import { OutboxRunner } from '../outbox/outbox-runner'
import {
  dropOutgoing,
  isDelayed,
  OutboxedMessage,
  OutgoingDraft,
  settleDispatched,
  snapshotOutgoing
} from '../outbox/outboxed-message'
import { FAILURE_HEADER } from '../recoverability'
import { UnrestoredValueWarning } from '../serialization/unrestored-value-warning'
import {
  Transport,
  TransportHeaderReserved,
  TransportMessage,
  TransportReplyNotSupported
} from '../transport'
import { describeMessage } from '../transport/describe-message'
import { isInstanceOf } from '../util/error-text'
import { randomUUID } from '../util/node-builtins'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { assertMessageName } from './assert-message-name'
import { assertNotReceived } from './assert-not-received'
import { DelayedDelivery } from './delayed-delivery'
import { SendOptions } from './send-options'
import { TransportSender } from './transport-sender'

/**
 * Takes a message given to `send()`, `publish()` or `reply()` through its attributes, the outgoing middleware and the
 * transport's check, to the outbox, the store or the transport
 */
export class MessageSender {
  /**
   * @param messagesBeingHandled the messages the bus is handling right now, so a reply is only sent while its request is
   * being handled
   * @param limitSend waits for a send made outside a message handling context for no longer than the bus has to stop
   * @param readsItsQueue whether the bus reads its queue, so replies can come back to it. A send-only bus and a
   * scheduler don't.
   */
  constructor(
    private readonly transport: Pick<
      Transport,
      | 'returnAddress'
      | 'endpointName'
      | 'sendToAddress'
      | 'resolveReturnAddress'
      | 'assertSendable'
    >,
    private readonly middlewarePipeline: Pick<
      MiddlewarePipeline,
      'runOutgoing'
    >,
    private readonly messageHandlingContext: Pick<
      MessageHandlingContext,
      'get' | 'getReceived'
    >,
    private readonly messagesBeingHandled: Pick<
      ReadonlyMap<TransportMessage<unknown>, unknown>,
      'has'
    >,
    private readonly delayedDelivery: Pick<
      DelayedDelivery,
      'resolveDueAt' | 'storeAndSettle'
    >,
    private readonly outboxRunner: Pick<
      OutboxRunner,
      'current' | 'addToCurrent'
    >,
    private readonly transportSender: Pick<
      TransportSender,
      'dispatchToTransport'
    >,
    private readonly limitSend: (
      send: () => Promise<void>,
      messageName: string
    ) => Promise<void>,
    private readonly unrestoredValueWarning: UnrestoredValueWarning,
    private readonly readsItsQueue: boolean,
    private readonly settledMessages: Pick<SettledMessageReporter, 'sending'>,
    private readonly logger: Logger
  ) {}

  /**
   * Publishes an event, as `BusInstance.publish()` describes
   */
  async publish<TEvent extends Event>(
    event: TEvent,
    options: SendOptions = {}
  ): Promise<void> {
    this.logger.debug('Publishing event', { messageName: event.$name })
    const dueAt = this.delayedDelivery.resolveDueAt(event, options)
    await this.dispatchOutgoing(
      {
        kind: 'publish',
        message: event,
        attributes: this.prepareTransportOptions(options),
        headers: {}
      },
      dueAt
    )
  }

  /**
   * Sends a command, as `BusInstance.send()` describes
   */
  async send<TCommand extends Command>(
    command: TCommand,
    options: SendOptions = {}
  ): Promise<void> {
    this.logger.debug('Sending command', { messageName: command.$name })
    const dueAt = this.delayedDelivery.resolveDueAt(command, options)
    await this.dispatchOutgoing(
      {
        kind: 'send',
        message: command,
        attributes: this.prepareTransportOptions(options),
        headers: {}
      },
      dueAt
    )
  }

  /**
   * Replies to a message by sending a message straight to its return address, through the outgoing middleware and
   * the handler's outbox like a send. The reply inherits the correlation id and sticky attributes the message
   * arrived with, rather than those of the current handling context, which a workflow handler changes to carry its
   * own workflow id.
   * @param request the message being replied to
   * @param message the reply
   * @param messageAttributes attributes to send the reply with, which replace the inherited ones
   * @throws ReplyOutsideHandlingContext if this bus isn't handling `request` in the current async context, or the
   * handler that replies has already finished
   * @throws DelayedReplyNotSupported if `deliverAfter` or `deliverAt` is given
   * @throws TransportReplyNotSupported if the transport doesn't implement `sendToAddress`
   * @throws ReturnAddressMissing if the message being replied to has no return address, and there's no outbox to fail
   * @throws ReturnAddressInvalid if the transport doesn't send to addresses like the message's return address, and
   * there's no outbox to fail
   */
  async reply(
    request: TransportMessage<unknown>,
    message: Message,
    messageAttributes: MessageAttributesInput = {}
  ): Promise<void> {
    if (!this.isHandlingInCurrentContext(request)) {
      throw new ReplyOutsideHandlingContext(message.$name)
    }
    // Typed out of reply(), but a caller may pass the options it gives send()
    if (
      'deliverAfter' in messageAttributes ||
      'deliverAt' in messageAttributes
    ) {
      throw new DelayedReplyNotSupported(message.$name)
    }
    if (!this.transport.sendToAddress) {
      throw new TransportReplyNotSupported(
        this.transport.constructor.name,
        message.$name
      )
    }
    // Resolved before anything is buffered or stored, and synchronously, so that a reply the handler doesn't await still
    // reaches its outbox
    let destination: string
    try {
      destination = this.resolveDestination(request, message)
    } catch (error) {
      const outbox = this.outboxRunner.current()
      if (outbox) {
        outbox.refuse(error)
        return
      }
      throw error
    }
    this.logger.debug('Replying to message', {
      ...describeMessage(request),
      replyName: message.$name
    })
    await this.dispatchOutgoing(
      {
        kind: 'reply',
        message,
        destination,
        attributes: this.prepareTransportOptions(
          messageAttributes,
          request.attributes
        ),
        headers: {}
      },
      undefined
    )
  }

  /**
   * The return address stamped on outgoing messages, so replies come back to this bus' queue: the transport's
   * `returnAddress`, or its `endpointName` when it has none. `undefined` for a send-only bus, a scheduler or a
   * transport with neither, which have no queue that's read.
   */
  private get returnAddress(): string | undefined {
    if (!this.readsItsQueue) {
      return undefined
    }
    return (
      this.transport.returnAddress || this.transport.endpointName || undefined
    )
  }

  /**
   * Gets the address to send a reply to from the return address of the message being replied to, which its sender chose
   * @throws ReturnAddressMissing if it has none
   * @throws ReturnAddressInvalid if the transport doesn't send to addresses like it
   */
  private resolveDestination(
    request: TransportMessage<unknown>,
    reply: Message
  ): string {
    const { replyTo } = request.attributes
    if (!replyTo) {
      throw new ReturnAddressMissing(request.domainMessage.$name, reply.$name)
    }
    return this.transport.resolveReturnAddress?.(replyTo) ?? replyTo
  }

  /**
   * Whether `request` is the message being handled in the current async context, and its handler, if one is
   * running there, hasn't finished. A handler context that was kept and called while another message is handled,
   * or from a timer that fires after its handler resolved, isn't.
   */
  private isHandlingInCurrentContext(
    request: TransportMessage<unknown>
  ): boolean {
    // Compared with the received message, since a workflow handler runs in a copy of the handling context
    const isRequest =
      this.messageHandlingContext.getReceived() === request &&
      this.messagesBeingHandled.has(request)
    // There's none in incoming middleware, which may reply for as long as the message is being handled
    const outbox = this.outboxRunner.current()
    return isRequest && (!outbox || outbox.state === OutboxState.Open)
  }

  /**
   * Runs the outgoing middleware for a message being sent or published. Its last step buffers the message in the
   * current handler's outbox, or when there's no handler running, sends it to the transport, or stores it in the
   * persistence if it's due later.
   * @param dueAt when the message is due, if it was sent with `deliverAfter` or `deliverAt`
   * @throws MessageNameMismatch if the static `NAME` of the message's class isn't its `$name`
   * @throws ReceivedMessageNotSendable if it's a message with a schema, as a handler received it
   * @throws the error of the transport's check, if no outbox was open when the message was sent
   */
  private async dispatchOutgoing(
    draft: OutgoingDraft,
    dueAt: Date | undefined
  ): Promise<void> {
    assertMessageName(draft.message)
    assertNotReceived(draft.message)
    // Read before the middleware runs, since a refusal belongs to the outbox that was current when the message was sent
    const outbox = this.outboxRunner.current()
    // Slow middleware may finish after the outbox has closed, and its send mustn't reject then either
    const openOutbox = outbox?.state === OutboxState.Open ? outbox : undefined
    const messageBeingHandled = this.messageHandlingContext.getReceived()
    const settle = Promise.withResolvers<void>()
    // Middleware may never look at it, so a rejection mustn't be reported as unhandled
    void settle.promise.catch(() => undefined)
    // A time that has already passed is sent straight away
    const delayedUntil =
      dueAt && dueAt.getTime() > Date.now() ? dueAt : undefined
    const context = {
      ...draft,
      ...(delayedUntil ? { dueAt: delayedUntil } : {}),
      dispatched: settle.promise
    } as OutgoingContext
    let dispatched = false
    let refusedInOutbox = false
    let outboxed: OutboxedMessage | undefined
    try {
      await this.middlewarePipeline.runOutgoing(context, async () => {
        dispatched = true
        const outgoingMessage = snapshotOutgoing(context, settle)
        // Checked before buffering, so a message the broker always refuses is never stored
        // A discarded outbox drops the message, so it needn't be one the broker accepts
        if (outbox?.state !== OutboxState.Discarded) {
          try {
            this.assertSendable(outgoingMessage)
          } catch (error) {
            // Middleware sets the headers, so a reserved one is the developer's mistake
            if (openOutbox && !isInstanceOf(error, TransportHeaderReserved)) {
              refusedInOutbox = true
              openOutbox.refuse(error)
            }
            // Settled here too, in case a middleware catches the error
            dropOutgoing(
              outgoingMessage,
              OutgoingMessageDropReason.Rejected,
              error
            )
            throw error
          }
        }
        this.settledMessages.sending(messageBeingHandled, outgoingMessage)
        if (this.readsItsQueue) {
          this.unrestoredValueWarning.checkSentMessage(outgoingMessage.message)
        }
        if (delayedUntil) {
          outgoingMessage.dueAt = delayedUntil
        }
        // Read again rather than using `outbox`, since middleware may call next() in another async context
        if (this.outboxRunner.addToCurrent(outgoingMessage)) {
          outboxed = outgoingMessage
          return
        }
        const send = async () =>
          isDelayed(outgoingMessage)
            ? this.delayedDelivery.storeAndSettle([outgoingMessage])
            : settleDispatched(
                [outgoingMessage],
                this.transportSender.dispatchToTransport(outgoingMessage)
              )
        await (this.messageHandlingContext.get()
          ? send()
          : this.limitSend(send, outgoingMessage.message.$name))
      })
    } catch (error) {
      // A middleware that throws after next() still rejects the send, so take back what was buffered
      if (outbox && outboxed) {
        outbox.remove(outboxed)
      }
      // A no-op if the message already reached the transport, or the transport's error already rejected it
      dropOutgoing(
        { message: context.message, settle },
        OutgoingMessageDropReason.Rejected,
        error
      )
      if (refusedInOutbox) {
        return
      }
      throw error
    }

    if (!dispatched) {
      dropOutgoing(
        { message: context.message, settle },
        OutgoingMessageDropReason.MiddlewareSkipped
      )
      this.logger.debug('Outgoing message was dropped by middleware', {
        kind: context.kind,
        messageName: context.message.$name,
        messageId: context.attributes.messageId
      })
    }
  }

  /**
   * Checks that a message doesn't set the bus' own header, and asks the transport whether its broker would take it
   * @throws TransportHeaderReserved if the message has a `bus-failure` header
   * @throws the error of the transport's check
   */
  private assertSendable(outgoingMessage: OutgoingDraft): void {
    const { message, attributes, headers } = outgoingMessage
    if (Object.hasOwn(headers, FAILURE_HEADER)) {
      // The bus writes it on dead-lettered messages, whatever the transport
      throw new TransportHeaderReserved(
        FAILURE_HEADER,
        this.transport.constructor.name
      )
    }
    this.transport.assertSendable?.({
      message,
      attributes,
      headers,
      ...(outgoingMessage.kind === 'reply'
        ? { destination: outgoingMessage.destination }
        : {})
    })
  }

  /**
   * Fills in the attributes of an outgoing message
   * @param clientOptions the attributes given by the caller, which win over everything else
   * @param inherited the attributes to take the correlation id and sticky attributes from. By default, those of the
   * current handling context, which a workflow handler gives its own workflow id.
   */
  private prepareTransportOptions(
    clientOptions: MessageAttributesInput,
    inherited: MessageAttributes | undefined = this.messageHandlingContext.get()
      ?.attributes
  ): MessageAttributes {
    const messageAttributes: MessageAttributes = {
      correlationId:
        clientOptions.correlationId || inherited?.correlationId || randomUUID(),
      // Unlike the correlation id, these identify this message, so they're never copied from the one being handled
      messageId: clientOptions.messageId || randomUUID(),
      sentAt: clientOptions.sentAt || new Date().toISOString(),
      attributes: clientOptions.attributes || {},
      stickyAttributes: {
        ...inherited?.stickyAttributes,
        ...clientOptions.stickyAttributes
      }
    }
    // Passing replyTo, even as undefined, replaces this bus' return address
    const replyTo = Object.hasOwn(clientOptions, 'replyTo')
      ? clientOptions.replyTo
      : this.returnAddress
    if (replyTo) {
      messageAttributes.replyTo = replyTo
    }

    return messageAttributes
  }
}
