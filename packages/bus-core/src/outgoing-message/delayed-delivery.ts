import { Message } from '@node-ts/bus-messages'
import { ConnectionHealth } from '../health'
import { Logger } from '../logger'
import { OutgoingMessageDropReason } from '../middleware'
import { inboxCleanupFor } from '../outbox/inbox-cleanup'
import {
  DelayedMessage,
  dropOutgoing,
  splitRepeatedIds,
  toOutgoingMessage
} from '../outbox/outboxed-message'
import { Serializer } from '../serialization'
import { BusDependencies } from '../service-bus/bus-dependencies'
import { InvalidOperation } from '../service-bus/error'
import { PeriodicTaskRunner } from '../util/periodic-task'
import { Persistence } from '../workflow/persistence'
import { isPersistenceShared } from '../workflow/persistence/persistence-users'
import { assertDeliveryOptions } from './assert-delivery-options'
import {
  DelayedDeliveryNotSupported,
  DelayedDeliveryUnsupportedReason,
  ParkingNotSupported
} from './error'
import { DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS } from './outgoing-message-dispatcher-options'
import { isOutgoingMessageStore } from './outgoing-message-store'
import { isParkingStore } from './parking-store'
import { RefusalRecorder } from './refusal-recorder'
import { ReplyDispatcher } from './reply-dispatcher'
import { ScheduledMessageDispatcher } from './scheduled-message-dispatcher'
import { SendOptions } from './send-options'
import { OutgoingMessageSender } from './stored-message-sender'
import { TransportSender } from './transport-sender'

/**
 * How a bus is configured to deliver stored messages
 */
export interface DelayedDeliveryRole {
  /**
   * Whether dispatching is on, which `withDelayedDelivery({ dispatch: false })` turns off
   */
  dispatch: boolean
  /**
   * How many refusals park a stored message, which `withDelayedDelivery({ parkAfterRefusals })` sets
   */
  parkAfterRefusals?: number | undefined
  /**
   * Whether the bus can be started, which a send-only bus or one with a `Receiver` can't. Only a started bus dispatches.
   */
  canStart: boolean
  /**
   * Whether the bus is configured with `withOutbox()`, or with `withSchedule()`, which uses an outbox and inbox too
   */
  outbox: boolean
  /**
   * Whether the bus is configured with `asScheduler()`
   */
  scheduler: boolean
}

/**
 * Everything about messages that wait in the persistence: when they're due, storing them, and running the dispatchers
 * that send them
 */
export class DelayedDelivery {
  private readonly scheduledMessageDispatcher:
    ScheduledMessageDispatcher | undefined
  /**
   * Sends stored replies, separately so that ones that can't be delivered don't hold up or pause other messages
   */
  private readonly replyDispatcher: ReplyDispatcher | undefined
  /**
   * Removes old inbox records, on a timer of its own so it never delays sending
   */
  private readonly inboxCleanup: PeriodicTaskRunner | undefined
  private readonly serializer: Serializer
  private hasWarnedOfNonDurableDelivery = false

  constructor(
    private readonly persistence: Persistence,
    transportSender: Pick<TransportSender, 'sendStoredMessage'>,
    {
      serializer,
      loggerFactory
    }: Pick<BusDependencies, 'serializer' | 'loggerFactory'>,
    private readonly options: DelayedDeliveryRole,
    private readonly logger: Logger
  ) {
    this.serializer = serializer
    if (isOutgoingMessageStore(persistence) && options.dispatch) {
      const dispatcherLogger = loggerFactory(
        '@node-ts/bus-core:outgoing-message-dispatcher'
      )
      const sendMessage: OutgoingMessageSender = async (
        outgoingMessage,
        timeoutMs
      ) => transportSender.sendStoredMessage(outgoingMessage, timeoutMs)
      const { parkAfterRefusals } = options
      // One for each dispatcher, so that replies, which requesters can make fail, don't hide sends in the logs
      const createRefusalRecorder = () =>
        parkAfterRefusals !== undefined && isParkingStore(persistence)
          ? new RefusalRecorder(
              persistence,
              parkAfterRefusals,
              dispatcherLogger,
              DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS.errorLogIntervalMs
            )
          : undefined
      this.scheduledMessageDispatcher = new ScheduledMessageDispatcher(
        persistence,
        sendMessage,
        dispatcherLogger,
        DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
        createRefusalRecorder()
      )
      this.replyDispatcher = new ReplyDispatcher(
        persistence,
        sendMessage,
        dispatcherLogger,
        DEFAULT_OUTGOING_MESSAGE_DISPATCHER_OPTIONS,
        createRefusalRecorder()
      )
      const cleanup = inboxCleanupFor(
        persistence,
        options.outbox,
        options.scheduler
      )
      this.inboxCleanup =
        cleanup && new PeriodicTaskRunner(cleanup, dispatcherLogger)
    }
  }

  /**
   * Whether this bus sends stored messages once it's started
   */
  get canDispatch(): boolean {
    return !!this.scheduledMessageDispatcher
  }

  /**
   * Whether stored messages can be claimed and sent, or `undefined` if this bus doesn't send them
   */
  get health():
    { claims: ConnectionHealth[]; sends: ConnectionHealth } | undefined {
    const { scheduledMessageDispatcher: scheduled, replyDispatcher: replies } =
      this
    return scheduled && replies
      ? { claims: [scheduled.claims, replies.claims], sends: scheduled.sends }
      : undefined
  }

  /**
   * Starts sending the stored messages that are due, and the inbox cleanup, if this bus does that
   */
  start(): void {
    this.scheduledMessageDispatcher?.start()
    this.replyDispatcher?.start()
    this.inboxCleanup?.start()
  }

  /**
   * Stops sending stored messages and the inbox cleanup, and waits for the sends and the batch that have started
   */
  async stop(): Promise<void> {
    await Promise.all([
      this.scheduledMessageDispatcher?.stop(),
      this.replyDispatcher?.stop(),
      this.inboxCleanup?.stop()
    ])
  }

  /**
   * Tells the dispatcher this bus stored a message, so that it's sent when it's due rather than on the next check
   * @param dueAt when the stored message is due
   */
  scheduled(dueAt: Date): void {
    this.scheduledMessageDispatcher?.scheduled(dueAt)
  }

  /**
   * Tells the dispatchers that this bus released messages it couldn't send, so they're sent without waiting for the
   * next check
   */
  released(): void {
    // Either may have some to send, and one that doesn't only makes a claim that finds nothing
    this.scheduledMessageDispatcher?.scheduled(new Date())
    this.replyDispatcher?.scheduled(new Date())
  }

  /**
   * Works out when a message sent with `deliverAfter` or `deliverAt` is due, and warns once if the persistence
   * won't keep it through a restart
   * @returns when the message is due, or `undefined` if it's sent straight away
   * @throws InvalidDeliveryOptions if `deliverAfter` or `deliverAt` isn't a usable time, or both are given
   * @throws DelayedDeliveryNotSupported if the persistence can't store messages to send later
   */
  resolveDueAt(message: Message, options: SendOptions): Date | undefined {
    if (!assertDeliveryOptions(message, options)) {
      return undefined
    }
    const { deliverAfter, deliverAt } = options
    if (!isOutgoingMessageStore(this.persistence)) {
      throw new DelayedDeliveryNotSupported(this.persistence.constructor.name)
    }
    const isSharedWithAnotherBus = isPersistenceShared(this.persistence)
    if (
      this.neverDispatches &&
      this.persistence.durable === false &&
      !isSharedWithAnotherBus
    ) {
      // Nothing would ever send it: this bus doesn't dispatch, and no other process can see the store
      throw new DelayedDeliveryNotSupported(
        this.persistence.constructor.name,
        DelayedDeliveryUnsupportedReason.NeverSent
      )
    }
    if (
      this.persistence.durable === false &&
      !this.hasWarnedOfNonDurableDelivery
    ) {
      this.hasWarnedOfNonDurableDelivery = true
      this.logger.warn(
        `Messages sent with deliverAfter or deliverAt are stored in ${this.persistence.constructor.name}, which doesn't survive a restart, so they're lost if the process stops before they're due. Configure a durable persistence with withPersistence(), such as PostgresPersistence from @node-ts/bus-postgres.`,
        { persistence: this.persistence.constructor.name }
      )
    }
    return deliverAt ?? new Date(Date.now() + (deliverAfter ?? 0))
  }

  /**
   * Stores delayed messages, and settles their `dispatched` promises: resolved once stored, rejected as `duplicate`
   * when a message with the same `messageId` was already stored, or with the persistence's error, which is rethrown
   */
  async storeAndSettle(outgoingMessages: DelayedMessage[]): Promise<void> {
    // Stores don't agree on how they report an id repeated within one batch, so only the first is given to the store
    const { unique, repeated } = splitRepeatedIds(outgoingMessages)
    if (repeated.length > 0) {
      this.warnOfDuplicates(repeated.map(m => m.attributes.messageId!))
    }
    repeated.forEach(m => dropOutgoing(m, OutgoingMessageDropReason.Duplicate))
    let stored: boolean[]
    try {
      stored = await this.storeOutgoing(unique)
    } catch (error) {
      unique.forEach(m => m.settle.reject(error))
      throw error
    }
    unique.forEach((m, index) =>
      stored[index]
        ? m.settle.resolve()
        : dropOutgoing(m, OutgoingMessageDropReason.Duplicate)
    )
  }

  /**
   * Warns when messages committed to the outbox that fail to send straight away would never be sent: this bus doesn't
   * send stored messages itself, and its persistence doesn't outlive the process or reach another bus.
   */
  warnIfOutboxIsNeverDispatched(): void {
    const isSharedWithAnotherBus = isPersistenceShared(this.persistence)
    if (
      this.options.outbox &&
      this.neverDispatches &&
      this.persistence.durable === false &&
      !isSharedWithAnotherBus
    ) {
      this.logger.warn(
        `Messages committed to the outbox that fail to send straight away are left in ${this.persistence.constructor.name} for a started bus to send, but this bus doesn't send them (it's send-only, has a receiver or has dispatching turned off), and ${this.persistence.constructor.name} isn't durable or used by another bus in this process, so they'd be lost. Use a durable persistence, such as PostgresPersistence from @node-ts/bus-postgres, that a started bus also uses.`,
        { persistence: this.persistence.constructor.name }
      )
    }
  }

  /**
   * Checks that the bus can park messages, if it's configured to. One with dispatching turned off needn't park them
   * itself: it leaves sending to another bus, such as a scheduler, which may share its configuration.
   * @throws ParkingNotSupported if the persistence can't park messages
   * @throws InvalidOperation if the bus can't be started, so it never sends stored messages
   */
  assertParkingIsPossible(): void {
    const { parkAfterRefusals, canStart, dispatch } = this.options
    if (parkAfterRefusals === undefined) {
      return
    }
    if (!canStart && dispatch) {
      throw new InvalidOperation(
        "withDelayedDelivery({ parkAfterRefusals }) can't work on a bus that's send-only or has a receiver, since it never sends the messages it stores. Set it on the bus that sends them, such as the scheduler, and leave it out here. If they share a configuration, add withDelayedDelivery({ dispatch: false }) to this bus."
      )
    }
    if (!isParkingStore(this.persistence)) {
      throw new ParkingNotSupported(this.persistence.constructor.name)
    }
  }

  /**
   * Whether this bus never sends stored messages itself
   */
  private get neverDispatches(): boolean {
    return !this.options.canStart || !this.options.dispatch
  }

  /**
   * Warns that delayed messages weren't stored, because messages with the same `messageId` are already scheduled
   * @param duplicateIds the ids of the messages that weren't stored
   */
  private warnOfDuplicates(duplicateIds: string[]): void {
    this.logger.warn(
      'Scheduled messages were not stored, because messages with the same messageId are already scheduled. Give each message sent with deliverAfter or deliverAt a messageId of its own.',
      { duplicateIds }
    )
  }

  /**
   * Stores messages in the persistence to send once they're due
   * @returns whether each message was stored, in order. One whose id was already stored is skipped. The ids must be
   * unique within `outgoingMessages`, so the store only reports ids it already had.
   * @throws DelayedDeliveryNotSupported if the persistence can't store messages to send later, which `send()` and
   * `publish()` have already checked
   */
  private async storeOutgoing(
    outgoingMessages: DelayedMessage[]
  ): Promise<boolean[]> {
    if (!isOutgoingMessageStore(this.persistence)) {
      throw new DelayedDeliveryNotSupported(this.persistence.constructor.name)
    }
    const toStore = outgoingMessages.map(outgoingMessage =>
      toOutgoingMessage(outgoingMessage, this.serializer, outgoingMessage.dueAt)
    )
    const duplicateIds = await this.persistence.storeOutgoingMessages(toStore)
    if (duplicateIds.length > 0) {
      this.warnOfDuplicates(duplicateIds)
    }
    this.logger.debug('Stored outgoing messages to send when they are due', {
      outgoingMessages: toStore.map(({ id, kind, dueAt }) => ({
        id,
        kind,
        dueAt
      }))
    })
    toStore.forEach(({ dueAt }) => this.scheduled(dueAt))
    const skipped = new Set(duplicateIds)
    return toStore.map(({ id }) => !skipped.has(id))
  }
}
