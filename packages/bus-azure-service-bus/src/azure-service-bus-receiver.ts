import {
  DeadLetterOptions,
  MessageHandlers,
  ServiceBusReceivedMessage,
  ServiceBusReceiver
} from '@azure/service-bus'
import {
  ConnectionHealth,
  Logger,
  MessageNotSendable,
  Milliseconds,
  serializeError
} from '@node-ts/bus-core'
import { EventEmitter } from 'node:events'
import { AzureServiceBusClients } from './azure-service-bus-clients'
import { DEFAULT_MAX_DELIVERY_COUNT } from './azure-service-bus-topology'
import { AzureServiceBusTransportConfiguration } from './azure-service-bus-transport-configuration'
import { lastError } from './client-error'
import { AzureServiceBusOperationTimedOut } from './error'
import { LinkState } from './link-state'
import {
  closeWithinLimit,
  OPERATION_TIMEOUT_MS,
  withTimeLimit
} from './with-time-limit'

const DEFAULT_MAX_AUTO_LOCK_RENEWAL_DURATION_MS: Milliseconds = 5 * 60 * 1000

enum ReceivedEvent {
  Received = 'received',
  Stopped = 'stopped'
}

/**
 * What the client calls that its types leave out. Another version may not.
 */
interface InternalMessageHandlers extends MessageHandlers {
  /**
   * Called each time the client begins to open the link, which waits for it
   */
  preInitialize(): Promise<void>
  /**
   * Called each time the link is open, before the client asks for messages on it, which waits for it
   */
  postInitialize(): Promise<void>
}

/**
 * Receives from the service queue, and settles what it received.
 *
 * The client calls back with each message, and asks Service Bus for another once the callback returns. So the callback of
 * each message is held until the message is settled, which limits how many are held at once to `concurrency`, and has the
 * client renew their locks meanwhile.
 */
export class AzureServiceBusReceiver {
  private receiver: ServiceBusReceiver | undefined
  private subscription: { close(): Promise<void> } | undefined
  private isStarted = false
  private link: LinkState | undefined
  /**
   * Messages Service Bus has delivered that `next()` hasn't returned yet
   */
  private readonly receivedMessages: ServiceBusReceivedMessage[] = []
  private readonly receivedEvents = new EventEmitter()
  /**
   * Releases the handler callback holding each message the current receiver delivered, once the message is settled
   */
  private readonly settlements = new Map<
    ServiceBusReceivedMessage,
    () => void
  >()
  /**
   * Callbacks of settled messages that weren't released, so the client didn't ask for more messages (see `release`)
   */
  private readonly heldCallbacks: (() => void)[] = []
  /**
   * Resolves once the last settlement given to the client has been sent (see `settlementTurn`)
   */
  private lastSettlementTurn: Promise<void> = Promise.resolve()
  /**
   * How many messages to hold at once
   */
  private concurrency = 1

  constructor(
    private readonly clients: AzureServiceBusClients,
    private readonly configuration: AzureServiceBusTransportConfiguration,
    private readonly logger: Logger
  ) {
    // Each waiting read listens for both events, and the bus reads `concurrency` messages at once
    this.receivedEvents.setMaxListeners(0)
  }

  /**
   * Whether it receives, or `unknown` if it was never started
   */
  get health(): ConnectionHealth {
    return this.link?.health ?? { status: 'unknown' }
  }

  /**
   * Starts receiving, on a new link
   * @param concurrency how many messages to hold at once
   */
  async start(concurrency: number): Promise<void> {
    // A restarted bus would otherwise leave the previous receiver's link open. Messages it delivered that are still
    // being handled settle by their lock tokens, which doesn't need the receiver they came from.
    // They don't use up the new receiver's concurrency either.
    this.releaseAll()
    // Without a time limit, since giving up would fail the restart, and the link closes once the connection is back
    await withTimeLimit(
      'close the previous link',
      undefined,
      this.clients.closed,
      async () => this.receiver?.close()
    )
    this.isStarted = true
    this.concurrency = concurrency
    const link = new LinkState(
      () => this.clients.isConnectionOpen,
      this.link?.saysWhenOpened
    )
    this.link = link
    this.receiver = this.clients
      .getClient()
      .createReceiver(this.configuration.queueName, {
        receiveMode: 'peekLock',
        maxAutoLockRenewalDurationInMs:
          this.configuration.maxAutoLockRenewalDurationInMs ??
          DEFAULT_MAX_AUTO_LOCK_RENEWAL_DURATION_MS,
        // The body is the serialized message, which the bus' serializer reads
        skipParsingBodyAsJson: true,
        // Converting dates also turns the bytes of a uuid or 64-bit integer into an object, losing its type. The
        // transport converts dates itself.
        skipConvertingDate: true
      })
    const handlers: InternalMessageHandlers = {
      preInitialize: async () => link.opening(),
      postInitialize: async () => link.opened(),
      processMessage: async message => {
        link.received()
        await this.holdUntilSettled(message)
      },
      processError: async ({ error, errorSource, entityPath }) => {
        if (errorSource === 'receive') {
          link.failed(error)
        }
        this.logger.error('Error receiving from Service Bus', {
          errorSource,
          entityPath,
          error: serializeError(error)
        })
      }
    }
    this.subscription = this.receiver.subscribe(handlers, {
      autoCompleteMessages: false,
      maxConcurrentCalls: this.concurrency
    })
  }

  /**
   * Stops receiving, ends the calls to `next()` that are waiting, and abandons the messages that weren't read. The link
   * stays open, so that the messages being handled can still be settled.
   */
  async stop(): Promise<void> {
    this.isStarted = false
    this.receivedEvents.emit(ReceivedEvent.Stopped)
    await closeWithinLimit(
      'stop receiving',
      this.subscription,
      this.logger,
      this.clients.closed
    )
    const unread = this.receivedMessages.splice(0)
    await Promise.all(
      unread.map(async message =>
        this.settle(message, 'abandoned', async () =>
          this.abandon(message)
        ).catch(error =>
          this.logger.warn(
            "Couldn't abandon a message that wasn't handled before the transport stopped. It's delivered again once its lock expires.",
            { messageId: message.messageId, error: serializeError(error) }
          )
        )
      )
    )
  }

  /**
   * Closes the link, after which messages can't be settled
   */
  async close(): Promise<void> {
    // Settled messages have released their callbacks, so this only frees callbacks of messages that weren't settled
    this.releaseAll()
    await closeWithinLimit(
      'close the link',
      this.receiver,
      this.logger,
      this.clients.closed
    )
    this.receiver = undefined
    this.subscription = undefined
  }

  /**
   * Waits for a message to be delivered that's still locked to this service, or for the transport to stop
   */
  async next(): Promise<ServiceBusReceivedMessage | undefined> {
    let message = await this.takeReceivedMessage()
    while (message && !(await this.isLocked(message))) {
      this.release(message)
      message = await this.takeReceivedMessage()
    }
    if (message) {
      this.warnOfLastDelivery(message)
    }
    return message
  }

  /**
   * Settles a message, then releases its receiver callback, whether or not settling succeeded. A message that's too
   * large to retry isn't released, since the bus dead-letters it next.
   */
  async settle(
    message: ServiceBusReceivedMessage,
    outcome: string,
    settlement: () => Promise<void>
  ): Promise<void> {
    try {
      await settlement()
    } catch (settlementError) {
      const error = lastError(settlementError)
      if (error instanceof MessageNotSendable) {
        throw error
      }
      this.logger.warn('Could not settle message', {
        messageId: message.messageId,
        deliveryCount: toDeliveryCount(message),
        outcome,
        error: serializeError(error)
      })
      this.release(message)
      throw error
    }
    this.release(message)
  }

  /**
   * Completes a message, which removes it from the queue. Call it in `settle()`, like the others below.
   */
  async complete(message: ServiceBusReceivedMessage): Promise<void> {
    await this.disposeOf(message, 'complete the message', async delivered =>
      this.receiver!.completeMessage(delivered)
    )
  }

  /**
   * Gives a message back, so Service Bus delivers it again at once
   */
  async abandon(message: ServiceBusReceivedMessage): Promise<void> {
    await this.disposeOf(message, 'abandon the message', async delivered =>
      this.receiver!.abandonMessage(delivered)
    )
  }

  /**
   * Moves a message to the dead letter queue
   * @param options the reason and description, and the application properties to set on it
   */
  async deadLetter(
    message: ServiceBusReceivedMessage,
    options: DeadLetterOptions & Record<string, string | number>
  ): Promise<void> {
    await this.disposeOf(message, 'dead-letter the message', async delivered =>
      this.receiver!.deadLetterMessage(delivered, options)
    )
  }

  /**
   * Extends a message's lock
   * @throws ServiceBusError if the lock is lost
   */
  async renewLock(message: ServiceBusReceivedMessage): Promise<void> {
    await withTimeLimit(
      'renew the lock',
      OPERATION_TIMEOUT_MS,
      this.clients.closed,
      async () => this.receiver!.renewMessageLock(message)
    )
  }

  /**
   * Hands a delivered message to `next()`, and holds the receiver's callback until the message is settled,
   * so Service Bus delivers at most `concurrency` messages at a time and keeps renewing their locks
   */
  private async holdUntilSettled(
    message: ServiceBusReceivedMessage
  ): Promise<void> {
    if (!this.isStarted) {
      await this.settlementTurn()
      await this.receiver?.abandonMessage(message).catch(() => undefined)
      return
    }
    const settled = new Promise<void>(resolve =>
      this.settlements.set(message, resolve)
    )
    this.receivedMessages.push(message)
    this.receivedEvents.emit(ReceivedEvent.Received)
    await settled
  }

  /**
   * Checks a message's lock hasn't expired while it waited to be read. The client moves `lockedUntilUtc` on each time
   * it renews the lock. A lock that looks expired is renewed rather than given up on, since Service Bus sets the time
   * and this machine's clock may be ahead of it.
   * @returns false if the lock is lost, so Service Bus delivers the message again
   */
  private async isLocked(message: ServiceBusReceivedMessage): Promise<boolean> {
    if (!message.lockedUntilUtc || +message.lockedUntilUtc > Date.now()) {
      return true
    }
    try {
      await this.renewLock(message)
      return true
    } catch (error) {
      this.logger.warn(
        'Skipped a message whose lock expired before it was handled. Service Bus delivers it again.',
        { messageId: message.messageId, error: serializeError(error) }
      )
      return false
    }
  }

  /**
   * Warns about a message that has been delivered `maxDeliveryCount` times. If it isn't settled, such as while every
   * retry is throttled, Service Bus dead-letters it, and nothing on it says why it failed. The limit is the configured
   * one, since reading the queue's own needs the Manage right. With a limit of 1 that's every message, so it only warns
   * about one that was delivered before.
   */
  private warnOfLastDelivery(message: ServiceBusReceivedMessage): void {
    const deliveryCount = toDeliveryCount(message)
    const maxDeliveryCount =
      this.configuration.maxDeliveryCount ?? DEFAULT_MAX_DELIVERY_COUNT
    if (deliveryCount > 1 && deliveryCount >= maxDeliveryCount) {
      this.logger.warn(
        "Received a message for the last time the configured maxDeliveryCount allows. If it can't be settled, and the queue has the same limit, Service Bus dead-letters it without its failure.",
        { messageId: message.messageId, deliveryCount, maxDeliveryCount }
      )
    }
  }

  /**
   * Takes the next delivered message, waiting for one unless the transport stops
   */
  private async takeReceivedMessage(): Promise<
    ServiceBusReceivedMessage | undefined
  > {
    const message = this.receivedMessages.shift()
    if (message || !this.isStarted) {
      return message
    }
    return new Promise(resolve => {
      const onReceived = () => {
        const received = this.receivedMessages.shift()
        if (received) {
          unsubscribe()
          resolve(received)
        }
      }
      const onStopped = () => {
        unsubscribe()
        resolve(undefined)
      }
      const unsubscribe = () => {
        this.receivedEvents.off(ReceivedEvent.Received, onReceived)
        this.receivedEvents.off(ReceivedEvent.Stopped, onStopped)
      }
      this.receivedEvents.on(ReceivedEvent.Received, onReceived)
      this.receivedEvents.on(ReceivedEvent.Stopped, onStopped)
    })
  }

  /**
   * Completes, abandons or dead-letters a message on the link that delivered it, or by its lock token if that link
   * has closed, or closes before Service Bus answers.
   *
   * The client should choose between them itself, but after a reconnect it still finds its receiver under the old
   * link's name, sees it's open again, and waits for an answer on the old link that never comes. It uses the lock
   * token for a message with no link, so that's what it's given. Replacing the receiver would also work, but stops
   * the lock renewal of every other message being handled.
   */
  private async disposeOf(
    message: ServiceBusReceivedMessage,
    operation: string,
    dispose: (message: ServiceBusReceivedMessage) => Promise<void>
  ): Promise<void> {
    await this.settlementTurn()
    if (isLinkOpen(message)) {
      try {
        await withTimeLimit(
          operation,
          OPERATION_TIMEOUT_MS,
          this.clients.closed,
          async () => dispose(message)
        )
        return
      } catch (error) {
        if (!(error instanceof AzureServiceBusOperationTimedOut)) {
          throw error
        }
      }
    }
    await withTimeLimit(
      operation,
      OPERATION_TIMEOUT_MS,
      this.clients.closed,
      async () => dispose(withoutLink(message))
    )
  }

  /**
   * Waits for a turn of the event loop that no other message is settled in. The client sends the settlements of a turn
   * together, and gives two messages that were delivered one after the other the outcome of the first. In the same turn,
   * a message that failed would be completed, and lost, with the one before it, or one that was handled would be
   * dead-lettered with it.
   */
  private async settlementTurn(): Promise<void> {
    this.lastSettlementTurn = this.lastSettlementTurn.then(
      async () => new Promise<void>(resolve => setImmediate(resolve))
    )
    return this.lastSettlementTurn
  }

  /**
   * Releases a message's receiver callback, which makes the client ask for another message. Each time its link
   * reconnects, the client asks for `concurrency` more messages without counting the ones it's already holding, so
   * while there are more than that, the callback is held until the receiver closes, which restores the limit.
   */
  private release(message: ServiceBusReceivedMessage): void {
    const releaseCallback = this.settlements.get(message)
    const isOverLimit = this.settlements.size > this.concurrency
    this.settlements.delete(message)
    if (!releaseCallback) {
      return
    }
    if (isOverLimit) {
      this.heldCallbacks.push(releaseCallback)
    } else {
      releaseCallback()
    }
  }

  /**
   * Releases every callback of a receiver that's closing, which asks for no more messages
   */
  private releaseAll(): void {
    this.settlements.forEach(releaseCallback => releaseCallback())
    this.settlements.clear()
    this.heldCallbacks.splice(0).forEach(releaseCallback => releaseCallback())
  }
}

/**
 * How many times Service Bus has delivered a message, this one included. The client gives the number before this one.
 */
const toDeliveryCount = (message: ServiceBusReceivedMessage): number =>
  (message.deliveryCount ?? 0) + 1

/**
 * What the client adds to a message it delivers, which its types leave out
 */
interface Delivered {
  delivery?: { link?: { is_open?: () => boolean } }
}

/**
 * Whether the link that delivered a message is still open. It closes for good when the connection drops, and the
 * client opens another.
 */
const isLinkOpen = (message: ServiceBusReceivedMessage): boolean =>
  (message as Delivered).delivery?.link?.is_open?.() ?? true

/**
 * The same message as if no link had delivered it, which the client settles by its lock token
 */
const withoutLink = (
  message: ServiceBusReceivedMessage
): ServiceBusReceivedMessage =>
  Object.create(message, {
    delivery: { value: {}, enumerable: true }
  }) as ServiceBusReceivedMessage
