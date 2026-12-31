import {
  Command,
  Event,
  Message,
  MessageAttributesInput
} from '@node-ts/bus-messages'
import { ClassHandlerNotResolved } from '../error'
import { Logger } from '../logger'
import { HandlerInvocationContext, IncomingContext } from '../middleware'
import { MiddlewarePipeline } from '../middleware/middleware-pipeline'
import { OutboxRunner } from '../outbox/outbox-runner'
import { UnitOfWorkContext } from '../outbox/unit-of-work-context'
import { SendOptions } from '../outgoing-message'
import { MessageSender } from '../outgoing-message/message-sender'
import { MessageLease } from '../recoverability/message-lease'
import { MessageSettler } from '../recoverability/message-settler'
import { applyMessageSchema } from '../serialization/apply-message-schema'
import { BusDependencies } from '../service-bus/bus-dependencies'
import { Transport, TransportMessage } from '../transport'
import { describeMessage } from '../transport/describe-message'
import { ClassConstructor } from '../util'
import { TelemetryFields } from '../wide-events'
import { SettledMessageReporter } from '../wide-events/settled-message-reporter'
import { PersistenceTransaction } from '../workflow/persistence'
import { HandlerDispatchRejected, HandlerNotRegistered } from './error'
import {
  FunctionHandler,
  Handler,
  HandlerDefinition,
  isClassHandler
} from './handler'
import { HandlerContext } from './handler-context'

/**
 * What recording a received message in the inbox found
 */
enum InboxResult {
  Recorded = 'recorded',
  AlreadyHandled = 'already-handled',
  NoMessageId = 'no-message-id'
}

/**
 * A context that the bus creates, which always has the members that are only optional for contexts of the user's own
 */
type CreatedByBus<TContext extends HandlerContext> = TContext &
  Required<
    Pick<TContext, keyof TContext & ('onSettled' | 'addTelemetryFields')>
  >

/**
 * Names a handler for `HandlerInvocationContext.handlerName`. Class handlers and named functions have their own
 * name, and the workflow registry names the handlers it registers after their workflow.
 */
const handlerNameOf = (handler: HandlerDefinition): string =>
  handler.name || 'anonymous'

/**
 * Calls the handlers of a received message, in the outbox they share: it creates their contexts, checks the inbox, and
 * resolves class handlers
 */
export class HandlerDispatcher {
  /**
   * @param leases the lease of each message the bus is handling right now
   */
  constructor(
    private readonly dependencies: Pick<
      BusDependencies,
      'handlerRegistry' | 'loggerFactory' | 'container' | 'workInProgress'
    >,
    private readonly transport: Pick<Transport, 'endpointName'>,
    private readonly middlewarePipeline: Pick<MiddlewarePipeline, 'runHandler'>,
    private readonly messageSender: MessageSender,
    private readonly messageSettler: Pick<
      MessageSettler<unknown>,
      | 'failMessage'
      | 'returnMessage'
      | 'bindRequestedSettlement'
      | 'noteInboxRecordCommitted'
    >,
    private readonly outboxRunner: Pick<
      OutboxRunner,
      'current' | 'runInOutbox'
    >,
    private readonly unitOfWorkContext: Pick<UnitOfWorkContext, 'runInScope'>,
    private readonly leases: ReadonlyMap<
      TransportMessage<unknown>,
      MessageLease
    >,
    private readonly settledMessages: Pick<
      SettledMessageReporter,
      'onSettled' | 'addFields' | 'handlerCalled' | 'skippedAsDuplicate'
    >,
    private readonly logger: Logger
  ) {}

  /**
   * Creates the context passed to incoming middleware. It's frozen, like the message it describes.
   */
  createIncomingContext(
    transportMessage: TransportMessage<unknown>
  ): CreatedByBus<IncomingContext> {
    return Object.freeze({
      ...this.createHandlerContext(transportMessage),
      message: transportMessage.domainMessage,
      attributes: transportMessage.attributes,
      transportMessage,
      requestedSettlement: this.messageSettler.bindRequestedSettlement(),
      onSettled: this.bindOnSettled(transportMessage)
    })
  }

  /**
   * Calls every handler of a message at once, in an outbox they share, unless the inbox shows this endpoint already
   * handled it
   * @throws HandlerNotRegistered if the message has no handler
   * @throws ReceivedMessageSchemaMismatch if the message doesn't match its schema
   * @throws HandlerDispatchRejected if any handler failed, or the transport refused a message one sent
   * @throws the persistence's or transport's error if the outbox can't be committed or flushed
   */
  async dispatchMessageToHandlers(
    transportMessage: TransportMessage<unknown>
  ): Promise<void> {
    const message = transportMessage.domainMessage
    const handlers = this.dependencies.handlerRegistry.get(
      this.dependencies.loggerFactory,
      message
    )
    if (handlers.length === 0) {
      throw new HandlerNotRegistered(message.$name)
    }
    let handledMessage: Message
    try {
      handledMessage = applyMessageSchema(
        this.dependencies.handlerRegistry.getMessageSchema(message.$name),
        message
      )
    } catch (error) {
      // Dead-letters it without asking the recoverability policy, since retrying can't fix it
      await this.messageSettler.failMessage()
      throw error
    }

    // The handlers share one outbox, so a handler that fails drops what the others sent too, rather than leaving it
    // to be sent again when the message is retried
    let isRecordedInInbox = false
    const handled = await this.outboxRunner.runInOutbox(
      message,
      async outbox => {
        // The inbox, first in the message's transaction, so the record is committed or rolled back with the handlers' work
        if (outbox.transaction) {
          const inbox = await this.recordInInbox(
            transportMessage,
            outbox.transaction
          )
          if (inbox === InboxResult.AlreadyHandled) {
            return false
          }
          isRecordedInInbox = inbox === InboxResult.Recorded
        }
        const handlerResults = await Promise.allSettled(
          handlers.map(async handler =>
            this.dispatchMessageToHandler(
              transportMessage,
              handledMessage,
              handler
            )
          )
        )
        const reasons = handlerResults
          .filter(result => result.status === 'rejected')
          .map(({ reason }) => reason as Error)
        const refusals = outbox.finishWork() as Error[]
        // Without a refusal, flushing the outbox reports why it can only be rolled back when a handler caught that error
        const rollbackError = outbox.rollbackOnly?.error as Error | undefined
        if (
          refusals.length &&
          rollbackError &&
          !reasons.includes(rollbackError)
        ) {
          reasons.push(rollbackError)
        }
        reasons.push(...refusals)
        if (reasons.length) {
          throw new HandlerDispatchRejected(reasons)
        }
        return true
      }
    )
    // runInOutbox also resolves when a handler failed or returned the message, after rolling the transaction back, so
    // the settler only notes the record if neither was requested
    if (isRecordedInInbox) {
      this.messageSettler.noteInboxRecordCommitted()
    }
    if (!handled) {
      this.settledMessages.skippedAsDuplicate(transportMessage)
      return
    }

    this.logger.debug('Message dispatched to all handlers', {
      ...describeMessage(transportMessage),
      numHandlers: handlers.length
    })
  }

  /**
   * Records a received message in the inbox, in the message's transaction, so a copy of it isn't handled again by
   * this endpoint. While another copy is being handled, it waits for that copy's transaction to end. A message whose
   * `messageId` is missing or isn't a string, such as one sent from outside the bus, can't be recognised, so it's always
   * handled.
   * @returns whether it was recorded, or this endpoint has already handled it, so its handlers are skipped and it's
   * deleted, or it has no `messageId`
   * @throws the persistence's error if the message can't be recorded, in which case it's retried
   */
  private async recordInInbox(
    transportMessage: TransportMessage<unknown>,
    transaction: PersistenceTransaction
  ): Promise<InboxResult> {
    const messageName = transportMessage.domainMessage.$name
    const messageId: unknown = transportMessage.attributes.messageId
    if (typeof messageId !== 'string' || !messageId) {
      this.logger.debug(
        'Message has no messageId that is a string, so it is handled without checking the inbox for a copy that was handled before',
        { messageName }
      )
      return InboxResult.NoMessageId
    }
    const recorded = await transaction.recordIncomingMessage(
      this.transport.endpointName,
      messageId
    )
    if (!recorded) {
      this.logger.info(
        'Message was already handled by this endpoint, so its handlers are skipped and it is deleted',
        { messageName, messageId, endpoint: this.transport.endpointName }
      )
    }
    return recorded ? InboxResult.Recorded : InboxResult.AlreadyHandled
  }

  /**
   * Creates the context passed to a handler. Its methods do what those of the bus do, so sends go through the handler's
   * outbox and pick up the correlation and sticky attributes of the message being handled, including the
   * workflow id when called from a workflow handler. Replies use the attributes the message arrived with instead.
   */
  private createHandlerContext(
    transportMessage: TransportMessage<unknown>
  ): CreatedByBus<HandlerContext> {
    return Object.freeze({
      correlationId: transportMessage.attributes.correlationId,
      signal: this.leases.get(transportMessage)?.signal,
      // Only set inside the outbox of a message, so incoming middleware, which runs outside it, has none
      transaction: this.outboxRunner.current()?.transaction,
      send: async <TCommand extends Command>(
        command: TCommand,
        options?: SendOptions
      ) => this.messageSender.send(command, options),
      publish: async <TEvent extends Event>(
        event: TEvent,
        options?: SendOptions
      ) => this.messageSender.publish(event, options),
      reply: async <TMessage extends Message>(
        message: TMessage,
        messageAttributes?: MessageAttributesInput
      ) =>
        this.messageSender.reply(transportMessage, message, messageAttributes),
      failMessage: async () => this.messageSettler.failMessage(),
      returnMessage: async () => this.messageSettler.returnMessage(),
      addTelemetryFields: (fields: TelemetryFields) =>
        this.settledMessages.addFields(transportMessage, fields)
    })
  }

  private bindOnSettled(
    transportMessage: TransportMessage<unknown>
  ): NonNullable<IncomingContext['onSettled']> {
    return listener =>
      this.settledMessages.onSettled(transportMessage, listener)
  }

  /**
   * Calls one handler for a message, wrapped in the handler middleware, inside the outbox the message's handlers
   * share
   * @param message the message the handler gets, which is the output of its schema if it has one
   */
  private async dispatchMessageToHandler(
    transportMessage: TransportMessage<unknown>,
    message: Message,
    handler: HandlerDefinition
  ): Promise<void> {
    const { attributes } = transportMessage
    this.settledMessages.handlerCalled(transportMessage, handlerNameOf(handler))
    const context = this.createHandlerContext(transportMessage)
    const invocationContext: CreatedByBus<HandlerInvocationContext> =
      Object.freeze({
        ...context,
        message,
        attributes,
        transportMessage,
        requestedSettlement: this.messageSettler.bindRequestedSettlement(),
        onSettled: this.bindOnSettled(transportMessage),
        handlerName: handlerNameOf(handler)
      })

    // The workflow registry opens a scope of its own for each workflow instance the handler handles
    await this.unitOfWorkContext.runInScope(
      { name: handlerNameOf(handler) },
      async () =>
        this.middlewarePipeline.runHandler(invocationContext, async () =>
          this.dependencies.workInProgress.runUserCode(async () =>
            this.invokeHandler(transportMessage, message, handler, context)
          )
        )
    )
  }

  /**
   * Resolves a class handler from the container, or constructs it, and calls it. A function handler is called as
   * it is.
   * @param transportMessage the delivery being handled, which the container is given so it can scope what it
   * resolves to that delivery
   * @param message the message the handler gets
   * @throws ClassHandlerNotResolved if a class handler can't be resolved or constructed
   */
  private async invokeHandler(
    transportMessage: TransportMessage<unknown>,
    message: Message,
    handler: HandlerDefinition,
    context: HandlerContext
  ): Promise<void> {
    const { attributes } = transportMessage
    const { container } = this.dependencies
    if (!isClassHandler(handler)) {
      const fnHandler = handler as FunctionHandler<Message>
      await fnHandler(message, attributes, context)
      return
    }

    const classHandler = handler as ClassConstructor<Handler<Message>>
    let handlerInstance: Handler<Message> | undefined
    if (!container) {
      // Without a container, class handlers are constructed like class workflows are
      try {
        handlerInstance = new classHandler()
      } catch (e) {
        throw new ClassHandlerNotResolved(
          classHandler.name,
          e instanceof Error ? e.message : String(e),
          e
        )
      }
    } else {
      try {
        handlerInstance = await container.get(classHandler, {
          message,
          messageAttributes: attributes,
          transportMessage
        })
      } catch (e) {
        throw new ClassHandlerNotResolved(
          classHandler.name,
          e instanceof Error ? e.message : String(e),
          e
        )
      }
      if (!handlerInstance) {
        throw new ClassHandlerNotResolved(
          classHandler.name,
          'Container failed to resolve an instance.'
        )
      }
    }

    await handlerInstance.handle(message, attributes, context)
  }
}
