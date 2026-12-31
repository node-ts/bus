import { Logger } from '../logger'
import { OutgoingMessageDropReason } from '../middleware'
import { serializeError } from '../util'
import { PersistenceTransaction } from '../workflow/persistence'
import { BufferedWorkflowStateStore } from './buffered-workflow-state-store'
import { TransactionRollbackReason } from './error'
import { dropOutgoing, OutboxedMessage } from './outboxed-message'
import { UnitOfWorkScope } from './unit-of-work-context'

/**
 * Names a message in a log, without what it holds
 */
const describeOutgoing = ({ message, attributes }: OutboxedMessage) => ({
  messageName: message.$name,
  messageId: attributes.messageId
})

export enum OutboxState {
  /**
   * The handlers are running, so outgoing messages are buffered
   */
  Open = 'open',
  /**
   * The handlers resolved and their buffered messages were dispatched
   */
  Flushed = 'flushed',
  /**
   * A handler failed and the buffered messages were dropped
   */
  Discarded = 'discarded'
}

/**
 * Why a transaction whose work goes on can only be rolled back
 */
export interface RollbackOnly {
  readonly reason: TransactionRollbackReason
  /**
   * What caused it, if that's known
   */
  readonly error: unknown
}

/**
 * Buffers the messages sent while a received message is handled, which all of its handlers share, or while the work
 * of a `transaction()` runs
 */
export class Outbox {
  private currentState = OutboxState.Open
  private bufferedMessages: OutboxedMessage[] = []
  /**
   * Why the outbox was discarded, which a message sent after that is dropped for too
   */
  private discardReason: OutgoingMessageDropReason | undefined
  /**
   * Whether the handlers, or the work of the `transaction()`, have finished, so a send that's refused after that has
   * nothing left to fail
   */
  private workFinished = false
  /**
   * The error of the first send that was refused, which fails the message or the `transaction()` once its work finishes
   */
  private refusal: { error: unknown } | undefined
  /**
   * Whether the transaction has been committed or rolled back
   */
  transactionEnded = false
  /**
   * The rollback of the transaction once it's begun, for whoever else has to wait until the database has answered it
   */
  rollback: Promise<void> | undefined
  /**
   * Called once the database has committed the transaction or rolled it back, or its connection was given up
   */
  onTransactionEnded: (() => void) | undefined
  /**
   * Why the transaction can only be rolled back, whatever its work goes on to do, and the first error that made it so
   */
  private rollbackOnlyBecause: RollbackOnly | undefined

  /**
   * @param transaction the persistence transaction the outbox is stored in and committed with, on a bus configured with
   * `withOutbox()`
   * @param workflowStateSaves the workflow state the handlers saved, held until the outbox is flushed, on a bus without
   * `withOutbox()`
   * @param logger the logger of the bus
   */
  constructor(
    readonly transaction: PersistenceTransaction | undefined,
    readonly workflowStateSaves:
      BufferedWorkflowStateStore<UnitOfWorkScope> | undefined,
    private readonly logger: Logger
  ) {}

  get state(): OutboxState {
    return this.currentState
  }

  /**
   * Why the transaction can only be rolled back, or `undefined` if it can still be committed
   */
  get rollbackOnly(): RollbackOnly | undefined {
    return this.rollbackOnlyBecause
  }

  /**
   * Has the transaction rolled back once its work finishes, even if that resolves. Only the first reason is kept.
   */
  setRollbackOnly(rollbackOnly: RollbackOnly): void {
    this.rollbackOnlyBecause ??= rollbackOnly
  }

  /**
   * The messages it holds, in the order they were sent
   */
  get messages(): readonly OutboxedMessage[] {
    return this.bufferedMessages
  }

  /**
   * Buffers an outgoing message, or drops it if the outbox was discarded
   * @param sentBy the handler call or workflow instance that sent it, if one did
   * @returns true if the outbox took the message (buffered or dropped), or false if it should be dispatched now
   */
  add(
    outgoingMessage: OutboxedMessage,
    sentBy: UnitOfWorkScope | undefined
  ): boolean {
    switch (this.currentState) {
      case OutboxState.Open:
        outgoingMessage.sentBy = sentBy
        this.bufferedMessages.push(outgoingMessage)
        return true
      case OutboxState.Flushed:
        this.logger.warn(
          'Message was sent after its handler resolved, so it will be dispatched immediately instead of outboxed. Await all sends in the handler to avoid this.',
          describeOutgoing(outgoingMessage)
        )
        return false
      case OutboxState.Discarded:
        this.logger.warn(
          'Message was sent after its handler failed and will be dropped',
          describeOutgoing(outgoingMessage)
        )
        dropOutgoing(
          outgoingMessage,
          this.discardReason ?? OutgoingMessageDropReason.HandlerFailed
        )
        return true
    }
  }

  /**
   * Takes back a message that was buffered, if it still is
   */
  remove(outgoingMessage: OutboxedMessage): void {
    this.bufferedMessages = this.bufferedMessages.filter(
      m => m !== outgoingMessage
    )
  }

  /**
   * Handles a send the transport refuses because of the message being handled, whose sender chose its return address
   * and the attributes a send inherits. Rejecting such a send would let that sender end the process, since a rejection
   * nothing awaits does. So it fails the message or `transaction()` once its work finishes, or is logged if it already
   * has.
   */
  refuse(error: unknown): void {
    if (this.workFinished) {
      this.logger.error(
        "The transport refused a message, and what sent it had already finished, so nothing fails and the message isn't sent. Await all sends in the handler to avoid this.",
        { error: serializeError(error) }
      )
      return
    }
    this.refusal ??= { error }
  }

  /**
   * Ends the time in which a refused send fails the message or `transaction()` of this outbox, because its work has
   * finished
   * @returns the error of the first send that was refused, if any was
   */
  finishWork(): unknown[] {
    this.workFinished = true
    return this.refusal ? [this.refusal.error] : []
  }

  /**
   * Drops what the outbox holds: its messages, rejecting their `dispatched` promises, and the workflow state saves it
   * holds without `withOutbox()`. Later sends into it are dropped too, for the same reason.
   */
  discard(reason: OutgoingMessageDropReason, cause?: unknown): void {
    this.currentState = OutboxState.Discarded
    this.discardReason = reason
    this.bufferedMessages.forEach(m => dropOutgoing(m, reason, cause))
    this.bufferedMessages = []
    this.workflowStateSaves?.discard()
  }

  /**
   * Closes the outbox before what it holds is sent, so that any later sends go straight to the transport instead of being
   * lost
   * @returns the messages it held
   */
  close(): OutboxedMessage[] {
    this.currentState = OutboxState.Flushed
    const outboxedMessages = this.bufferedMessages
    this.bufferedMessages = []
    return outboxedMessages
  }
}
