import { Message } from '@node-ts/bus-messages'
import { Logger } from '../logger'
import { MessageLifecycleContext } from '../message-lifecycle-context'
import { OutgoingMessageDropReason } from '../middleware'
import { DelayedDelivery } from '../outgoing-message/delayed-delivery'
import { DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS } from '../outgoing-message/outgoing-message-dispatcher-options'
import { TransportSender } from '../outgoing-message/transport-sender'
import { Serializer } from '../serialization'
import { Milliseconds, serializeError } from '../util'
import { AsyncLocalStorage } from '../util/node-builtins'
import { Persistence, PersistenceTransaction } from '../workflow/persistence'
import { BufferedWorkflowStateStore } from './buffered-workflow-state-store'
import {
  CommittedMessage,
  CommittedMessageSender
} from './committed-message-sender'
import {
  TransactionNotActive,
  TransactionNotActiveReason,
  TransactionRollbackReason,
  TransactionRolledBack
} from './error'
import { Outbox, OutboxState } from './outbox'
import { OutboxPersistence } from './outbox-persistence'
import {
  dropOutgoing,
  isDelayed,
  OutboxedMessage,
  settleDispatched,
  splitRepeatedIds,
  toOutgoingMessage
} from './outboxed-message'
import { UnitOfWorkContext, UnitOfWorkScope } from './unit-of-work-context'

/**
 * Runs work in an outbox, then commits it, rolls it back or flushes it, in an order that the delivery guarantees rest
 * on. Each bus has its own, so work on one bus never sees another's outbox.
 */
export class OutboxRunner {
  private readonly storage = new AsyncLocalStorage<Outbox>()
  private readonly committedMessageSender: CommittedMessageSender | undefined

  /**
   * @param outboxPersistence the persistence, when the bus is configured with `withOutbox()`
   * @param assertNotGivenUp throws if the bus has been disposed without waiting for the work, whose outbox is then dropped
   * @param transactionTimeoutMs how long a transaction may wait for this process, or undefined for no limit
   */
  constructor(
    private readonly persistence: Persistence,
    private readonly outboxPersistence: OutboxPersistence | undefined,
    private readonly serializer: Serializer,
    private readonly transportSender: Pick<
      TransportSender,
      'dispatchToTransport'
    >,
    private readonly delayedDelivery: Pick<
      DelayedDelivery,
      'storeAndSettle' | 'scheduled' | 'released'
    >,
    private readonly messageLifecycleContext: Pick<
      MessageLifecycleContext,
      'isFailedOrReturned' | 'noteFlushBegan'
    >,
    private readonly unitOfWorkContext: UnitOfWorkContext,
    private readonly assertNotGivenUp: () => void,
    private readonly logger: Logger,
    private readonly transactionTimeoutMs?: Milliseconds
  ) {
    this.committedMessageSender =
      outboxPersistence &&
      new CommittedMessageSender(
        outboxPersistence,
        transportSender,
        delayedDelivery,
        logger
      )
  }

  /**
   * Gets the outbox of the message being handled, or of the `transaction()` running, in the current async stack
   * @returns the outbox, which may be closed by now, or `undefined` outside both
   */
  current(): Outbox | undefined {
    return this.storage.getStore()
  }

  /**
   * Buffers an outgoing message in the current outbox, if there is one: that of the message being handled, or of a
   * `transaction()`.
   * @returns true if the outbox took the message (buffered or dropped), or false if it should be dispatched now
   */
  addToCurrent(outgoingMessage: OutboxedMessage): boolean {
    // The outbox only exists while handlers are running. Sends from elsewhere in the handling context, such as
    // incoming middleware, have no outbox and are dispatched directly.
    const outbox = this.current()
    if (!outbox) {
      return false
    }
    return outbox.add(outgoingMessage, this.unitOfWorkContext.currentScope())
  }

  /**
   * Runs work with an outbox of its own, which holds the messages it sends until it resolves: one for each message
   * received, which all of its handlers share, and one for each `transaction()`. With `withOutbox()`, the work runs in
   * a transaction of the persistence too, which the outbox is stored in and committed with, and workflow state is
   * read and saved in it. Without it, the workflow state saved is held until the outbox is flushed. If the work
   * throws, the outbox is discarded and the transaction rolled back.
   * @param message the message being handled, or `undefined` for a `transaction()`
   * @param work what to run, given its outbox
   * @param beginFlush called once the work has ended, and throws if nothing it did may be kept any more
   * @param onEnded called once the transaction has ended. If it was committed, its messages are sent after that.
   * @param givenUp rolls the transaction back once it's aborted, even if the work never ends. What the work still does is
   * dropped, unless the transaction is being committed by then.
   * @returns what the work returns, once the outbox is flushed
   * @throws the error the work throws, or the persistence's error if the transaction can't be begun or committed
   */
  async runInOutbox<TResult>(
    message: Message | undefined,
    work: (outbox: Outbox) => Promise<TResult>,
    beginFlush = this.assertNotGivenUp,
    onEnded?: () => void,
    givenUp?: AbortSignal
  ): Promise<TResult> {
    const transaction = await this.outboxPersistence?.beginTransaction({
      messageName: message?.$name,
      ...(this.transactionTimeoutMs === undefined
        ? {}
        : { timeoutMs: this.transactionTimeoutMs })
    })
    const workflowStateSaves = transaction
      ? undefined
      : new BufferedWorkflowStateStore(this.persistence, () =>
          this.unitOfWorkContext.currentScope()
        )
    const outbox = new Outbox(transaction, workflowStateSaves, this.logger)
    outbox.onTransactionEnded = onEnded
    givenUp?.addEventListener('abort', () => {
      // It never rejects
      void this.rollback(outbox)
    })
    return this.storage.run(outbox, async () =>
      this.unitOfWorkContext.run(
        transaction ?? workflowStateSaves!,
        async () => {
          try {
            let result: TResult
            try {
              result = await work(outbox)
            } catch (error) {
              outbox.discard(
                message
                  ? OutgoingMessageDropReason.HandlerFailed
                  : OutgoingMessageDropReason.TransactionWorkFailed,
                error
              )
              throw error
            }
            await this.flushOutbox(outbox, message, beginFlush)
            return result
          } finally {
            // Whatever failed, such as a message that couldn't be converted to store it, the transaction is never left
            // open, holding its connection and locks
            await this.rollback(outbox)
          }
        }
      )
    )
  }

  /**
   * Runs the work of a `transaction()`: in an outbox and transaction of its own, or joined to those already running
   * @param work what to run, given the outbox whose transaction it runs in
   * @param beginFlush as for `runInOutbox()`. It isn't called if the work joined a transaction, and nor is `onEnded`.
   * @param onEnded as for `runInOutbox()`
   * @param givenUp as for `runInOutbox()`
   * @returns what the work returns, once the transaction is committed, or straight away if it joined one
   * @throws the error the work throws, the first refusal of a message it sent, or the persistence's error if the
   * transaction can't be begun or committed
   */
  async runInTransaction<TResult>(
    work: (outbox: Outbox) => Promise<TResult>,
    beginFlush: () => void,
    onEnded?: () => void,
    givenUp?: AbortSignal
  ): Promise<TResult> {
    const outbox = this.current()
    if (outbox?.transaction && outbox.state === OutboxState.Open) {
      try {
        return await work(outbox)
      } catch (error) {
        // The work is part of the transaction it joined, so that can't be committed without it, even if the error
        // is caught
        outbox.setRollbackOnly({
          reason: TransactionRollbackReason.JoinedWorkFailed,
          error
        })
        throw error
      }
    }
    return this.runInOutbox(
      undefined,
      async newOutbox => {
        let result: TResult
        try {
          result = await work(newOutbox)
        } catch (error) {
          newOutbox
            .finishWork()
            .forEach(refusal =>
              this.logger.error(
                'The work of a transaction() threw, after the transport had also refused a message it sent. The transaction() rejects with what the work threw.',
                { error: serializeError(refusal) }
              )
            )
          throw error
        }
        const refusals = newOutbox.finishWork()
        if (refusals.length > 0) {
          if (newOutbox.rollbackOnly) {
            this.logger.error(
              'A transaction() had to be rolled back, since work that joined it threw or failTransaction() was called, and the transport also refused a message sent in it. The transaction() rejects with the refusal.',
              {
                reason: newOutbox.rollbackOnly.reason,
                error: serializeError(newOutbox.rollbackOnly.error)
              }
            )
          }
          throw refusals[0]
        }
        return result
      },
      beginFlush,
      onEnded,
      givenUp
    )
  }

  /**
   * Has the transaction of an outbox rolled back once its work finishes, for `failTransaction()`. If it's being rolled back
   * already, there's nothing left to do.
   * @param cause why, if the caller said
   * @throws TransactionNotActive if it's too late, since the transaction is being committed or has been
   */
  failTransaction(outbox: Outbox, cause: unknown): void {
    if (outbox.state === OutboxState.Flushed) {
      throw new TransactionNotActive(
        'failTransaction()',
        this.persistence.constructor.name,
        TransactionNotActiveReason.Ended
      )
    }
    outbox.setRollbackOnly({
      reason: TransactionRollbackReason.FailTransactionRequested,
      error: cause
    })
  }

  /**
   * Dispatches the messages buffered while the handlers ran, once they all resolve. If the message being handled was
   * failed or returned by then, with `failMessage()` or `returnMessage()`, the outbox is discarded instead and its
   * transaction rolled back, as when a handler throws: the message will be dead-lettered or handled again, so its
   * sends would be wrong or duplicated. That's decided first, before anything is dispatched.
   *
   * With `withOutbox()`, the messages are stored in the outbox's transaction, which is committed before any is sent.
   * Without it, the workflow state the handlers saved is saved first, then the messages are sent.
   * @param message the message being handled, or `undefined` for the outbox of a `transaction()`
   * @throws ShutdownTimeoutPassed if the bus has been disposed without waiting for the work. That's only checked here:
   * once a flush has begun, it's finished, and the message is settled.
   * @throws TransactionRolledBack if the outbox's transaction can only be rolled back: work given to `transaction()` threw
   * while it was joined to it, or `failTransaction()` was called
   * @throws the persistence's error if the transaction can't be committed, or the workflow state can't be saved,
   * such as when it was saved elsewhere since it was read, in which case nothing is sent
   */
  private async flushOutbox(
    outbox: Outbox,
    message: Message | undefined,
    beginFlush: () => void
  ): Promise<void> {
    try {
      beginFlush()
    } catch (error) {
      outbox.discard(
        message
          ? OutgoingMessageDropReason.HandlerFailed
          : OutgoingMessageDropReason.TransactionWorkFailed,
        error
      )
      throw error
    }
    if (message) {
      this.messageLifecycleContext.noteFlushBegan()
    }

    if (outbox.rollbackOnly) {
      const { reason, error } = outbox.rollbackOnly
      outbox.discard(OutgoingMessageDropReason.TransactionWorkFailed, error)
      await this.rollback(outbox)
      throw new TransactionRolledBack(
        reason,
        this.persistence.constructor.name,
        error
      )
    }

    if (message && this.messageLifecycleContext.isFailedOrReturned()) {
      if (outbox.messages.length > 0) {
        this.logger.debug(
          'Message was failed or returned, so the messages its handlers sent are dropped',
          { messageName: message.$name, dropped: outbox.messages.length }
        )
      }
      outbox.discard(OutgoingMessageDropReason.MessageFailedOrReturned)
      await this.rollback(outbox)
      return
    }

    if (outbox.transaction) {
      // Close the outbox before flushing so that any later sends go straight to the transport instead of being lost
      await this.commitOutbox(outbox, outbox.transaction, outbox.close())
      return
    }

    // Saved before anything is sent, so a state saved elsewhere since it was read fails the message, and the retry
    // makes the changes and sends the messages again
    const saves = await outbox.workflowStateSaves?.apply()
    if (saves?.failure) {
      await this.sendForSavedScopes(outbox, saves.savedBy)
      outbox.discard(
        OutgoingMessageDropReason.HandlerFailed,
        saves.failure.error
      )
      throw saves.failure.error
    }

    // Close the outbox before flushing so that any later sends go straight to the transport instead of being lost. Only
    // reached when the message wasn't failed or returned, so a discarded outbox schedules nothing either.
    await this.dispatchOutboxed(outbox.close())
  }

  /**
   * Sends the messages of the handler calls and workflow instances whose workflow state was saved before another save
   * failed, on a bus without `withOutbox()`. The message is then retried, and those handlers find their state saved, so they could
   * skip sending the messages again: sending them now means they may be sent twice, but aren't lost. A failure to send
   * them is logged, since the message fails anyway.
   */
  private async sendForSavedScopes(
    outbox: Outbox,
    savedBy: Set<UnitOfWorkScope>
  ): Promise<void> {
    const toSend = outbox.messages.filter(
      ({ sentBy }) => sentBy !== undefined && savedBy.has(sentBy)
    )
    if (toSend.length === 0) {
      return
    }
    toSend.forEach(m => outbox.remove(m))
    this.logger.warn(
      "Saving a workflow's state failed after other workflows' state was saved, so the messages those workflows sent are sent before the message is retried. They may be sent again by the retry. Use withOutbox() to save state and send messages together.",
      {
        savedBy: [...savedBy].map(({ name }) => name),
        numMessages: toSend.length
      }
    )
    try {
      await this.dispatchOutboxed(toSend)
    } catch (error) {
      this.logger.error(
        'Failed to send the messages of workflows whose state was saved',
        { error: serializeError(error) }
      )
    }
  }

  /**
   * Stores the delayed messages of an outbox and sends the rest, a few at a time, settling their `dispatched`
   * promises
   * @throws the persistence's or transport's error, once every message has been sent or dropped
   */
  private async dispatchOutboxed(
    outboxedMessages: OutboxedMessage[]
  ): Promise<void> {
    const delayedMessages = outboxedMessages.filter(isDelayed)
    const immediateMessages = outboxedMessages.filter(m => !isDelayed(m))
    if (delayedMessages.length > 0) {
      try {
        await this.delayedDelivery.storeAndSettle(delayedMessages)
      } catch (error) {
        immediateMessages.forEach(m =>
          dropOutgoing(m, OutgoingMessageDropReason.OutboxFlushFailed)
        )
        throw error
      }
    }
    if (immediateMessages.length > 0) {
      // In case of a large number of messages to send, use a worker pool to dispatch so that we don't blow out heap usage
      const dispatchWorkerCount = Math.min(immediateMessages.length, 10)
      const workers = new Array(dispatchWorkerCount)
        .fill(undefined)
        .map(async () => {
          while (true) {
            const messageToSend = immediateMessages.shift()
            if (messageToSend === undefined) {
              break
            }
            // The outgoing middleware already ran when the message was sent, so it isn't run again. It's sent in
            // the async context it was sent in, so tracing spans started around next() are active.
            await messageToSend.runInSendContext(async () =>
              settleDispatched(
                [messageToSend],
                this.transportSender.dispatchToTransport(messageToSend)
              )
            )
          }
        })

      const results = await Promise.allSettled(workers)
      // Each worker stops at its first failed send, so messages are only left over when every worker failed
      immediateMessages.forEach(m =>
        dropOutgoing(m, OutgoingMessageDropReason.OutboxFlushFailed)
      )
      const failure = results.find(result => result.status === 'rejected')
      if (failure) {
        throw failure.reason
      }
    }
  }

  /**
   * Stores an outbox's messages in its transaction and commits it, then sends the messages that aren't delayed and
   * deletes them from the store. The others are sent by the dispatcher once they're due.
   *
   * Their `dispatched` promises settle at the commit: resolved for those committed, which the dispatcher sends if
   * sending them now fails, rejected as `duplicate` for those whose `messageId` was already stored, or rejected as
   * `transaction-failed` if nothing could be kept.
   * @throws the persistence's error if the messages can't be converted or stored, or the transaction committed, in
   * which case nothing was kept or sent, unless the connection was lost while it was being committed. The caller rolls the
   * transaction back if it's still open.
   */
  private async commitOutbox(
    outbox: Outbox,
    transaction: PersistenceTransaction,
    outboxedMessages: OutboxedMessage[]
  ): Promise<void> {
    const { leaseMs, sendTimeoutMs } =
      DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS
    const storedAt = Date.now()
    // Stores don't agree on how they report an id repeated within one batch, so only the first is given to the store
    const { unique, repeated } = splitRepeatedIds(outboxedMessages)
    let committed: CommittedMessage[]
    let duplicateIds: string[]
    try {
      const toStore = unique.map((outboxedMessage): CommittedMessage => ({
        outboxedMessage,
        outgoingMessage: isDelayed(outboxedMessage)
          ? toOutgoingMessage(
              outboxedMessage,
              this.serializer,
              outboxedMessage.dueAt
            )
          : // Only this process sends it until the lease ends, so the dispatcher doesn't send it at the same time
            toOutgoingMessage(
              outboxedMessage,
              this.serializer,
              new Date(storedAt),
              leaseMs
            )
      }))
      duplicateIds =
        toStore.length > 0
          ? await transaction.storeOutgoingMessages(
              toStore.map(({ outgoingMessage }) => outgoingMessage)
            )
          : []
      if (outbox.transactionEnded) {
        // Given up on while the messages were being stored
        throw new TransactionNotActive(
          'commit',
          this.persistence.constructor.name,
          TransactionNotActiveReason.Ended
        )
      }
      // Ends the transaction, even when it throws
      outbox.transactionEnded = true
      await transaction.commit()
      outbox.onTransactionEnded?.()
      const notStoredIds = new Set(duplicateIds)
      committed = toStore.filter(
        ({ outgoingMessage: { id } }) => !notStoredIds.has(id)
      )
    } catch (error) {
      outboxedMessages.forEach(m =>
        dropOutgoing(m, OutgoingMessageDropReason.TransactionFailed, error)
      )
      throw error
    }

    const allDuplicateIds = [
      ...repeated.map(m => m.attributes.messageId!),
      ...duplicateIds
    ]
    if (allDuplicateIds.length > 0) {
      this.logger.warn(
        'Messages were not stored in the outbox, because messages with the same messageId are already stored. Give each message its own messageId.',
        { duplicateIds: allDuplicateIds }
      )
    }
    const committedMessages = new Set(
      committed.map(({ outboxedMessage }) => outboxedMessage)
    )
    outboxedMessages.forEach(m =>
      committedMessages.has(m)
        ? m.settle.resolve()
        : dropOutgoing(m, OutgoingMessageDropReason.Duplicate)
    )
    committed
      .filter(({ outboxedMessage }) => isDelayed(outboxedMessage))
      .forEach(({ outgoingMessage }) =>
        this.delayedDelivery.scheduled(outgoingMessage.dueAt)
      )
    await this.committedMessageSender?.send(
      committed.filter(({ outboxedMessage }) => !isDelayed(outboxedMessage)),
      // A send can take up to sendTimeoutMs, and mustn't outlive the lease, or the dispatcher could send it too
      storedAt + leaseMs - sendTimeoutMs
    )
  }

  /**
   * Rolls back an outbox's transaction, if it has one that hasn't ended. It never throws, so the error that caused
   * it isn't lost; the rollback ends the transaction even when it fails. A second call waits for the first, which still holds
   * the connection.
   */
  private async rollback(outbox: Outbox): Promise<void> {
    await (outbox.rollback ??= this.rollbackOnce(outbox))
  }

  private async rollbackOnce(outbox: Outbox): Promise<void> {
    if (!outbox.transaction || outbox.transactionEnded) {
      return
    }
    outbox.transactionEnded = true
    try {
      await outbox.transaction.rollback()
    } catch (error) {
      this.logger.error('Failed to roll back a transaction', {
        error: serializeError(error)
      })
    }
    outbox.onTransactionEnded?.()
  }
}
