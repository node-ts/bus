import {
  Logger,
  Milliseconds,
  ResourcesNotProvisioned,
  serializeError
} from '@node-ts/bus-core'
import { Channel, Message } from 'amqplib'
import {
  isChannelLost,
  isNotFound,
  isQueueUnavailable,
  isRefused,
  isTemporaryRefusal
} from './broker-error'
import { abandonChannel, RabbitMqConnection } from './rabbitmq-connection'
import { RabbitMqLimits } from './rabbitmq-limits'
import {
  DEFAULT_EXCHANGE,
  OutgoingRabbitMqMessage
} from './rabbitmq-message-format'
import { RabbitMqTopologyDefinition } from './rabbitmq-topology'
import { RabbitMqTopologyKeeper } from './rabbitmq-topology-keeper'
import { RepeatedErrorLog } from './repeated-error-log'
import { StopPeriod } from './stop-period'

/**
 * Why the topology may be missing, so that RabbitMQ could confirm a message that needs it and then drop it
 */
export interface TopologyRefusal {
  queueName: string
  /**
   * Whether messages wait, because it may pass without anyone fixing it, such as while the node that has a queue is down.
   * Otherwise they're rejected.
   */
  isTemporary: boolean
  /**
   * The error RabbitMQ refused to declare it with, once it has
   */
  error?: Error & { code: number }
  /**
   * Whether messages are only rejected because the bus has stopped, so they can't wait any longer
   */
  hasStopped?: boolean
}

/**
 * What holds the messages that wait for the service queue: the publisher, which asks this class about each of them
 */
export interface HeldMessages {
  readonly heldCount: number
  /**
   * Asks again about each message that waits
   */
  recheckHeld(): void
}

/**
 * Knows whether the service queue may be missing, gets it back, and decides what happens to messages meanwhile. RabbitMQ
 * confirms a message whose exchange has no queue bound to it, and then drops it.
 *
 * `refusal` is set from when the broker cancels the consumer, says that the queue is missing, or refuses to declare the
 * topology again, until it accepts the topology. When the bus didn't provision at startup, that's until the queue exists. Until then:
 *
 * - A message this service handles waits, or is rejected if somebody has to fix the queue first (`refusalFor`). That's only
 *   known when the bus provisioned at startup.
 * - A retry waits, since it comes back through the queue's exchange, unless the queue is still consumed from. Its
 *   delay is lengthened if it could fall due before the queue is bound to that exchange (`delayUntilBound`).
 * - Anything else is sent, dead letters included.
 * - Once the time that stopping takes has passed, nothing waits. Sends are rejected, and retries dead-lettered.
 * - A message whose consumer the broker cancelled is copied, rather than left to the broker, when the bus stops before
 *   reading it or its channel is lost (`takesBack`).
 */
export class RabbitMqServiceQueue {
  private currentRefusal: TopologyRefusal | undefined
  private isRestoring = false
  /**
   * Whether it's consumed from, or was when the transport stopped, so it's there and takes messages back
   */
  private isConsumed = false
  private isConsumerRecovering = false
  /**
   * The tags of the consumers that the broker cancelled. The queue that it delivered their messages from was probably
   * deleted, so it wouldn't take one back, even if there's a new queue with that name.
   */
  private readonly cancelledTags = new Set<string>()
  /**
   * Whether the broker's last answer was that the queue is only unavailable. It then has the messages that weren't settled,
   * so a copy of one would be another message.
   */
  private isUnavailable = false
  /**
   * When the queue was last found again after it was missing, on the clock of `performance.now()`
   */
  private foundAt = -Infinity
  private held: HeldMessages | undefined
  private readonly refusalLog: RepeatedErrorLog

  /**
   * @param definition the names of the queue and of the dead letter queue
   * @param connection the connection to check and declare the queue on
   * @param topology declares and checks what's on the broker
   * @param stopPeriod how long messages can wait once the transport stops
   * @param limits how long a queue that's back may not be bound yet
   * @param logger the transport's logger
   */
  constructor(
    private readonly definition: RabbitMqTopologyDefinition,
    private readonly connection: RabbitMqConnection,
    private readonly topology: RabbitMqTopologyKeeper,
    private readonly stopPeriod: StopPeriod,
    private readonly limits: RabbitMqLimits,
    private readonly logger: Logger
  ) {
    this.refusalLog = new RepeatedErrorLog(logger)
  }

  /**
   * Set while the queue or its bindings may be missing
   */
  get refusal(): TopologyRefusal | undefined {
    return this.currentRefusal
  }

  /**
   * Whether a received message is lost unless a copy of it is kept, because the transport stopped while the queue may be
   * missing
   */
  get mayLoseOriginals(): boolean {
    return this.stopPeriod.signal.aborted && this.isInDoubt
  }

  /**
   * Whether the queue may be missing, or not be the one that messages were received from, so that returning them to it
   * could lose them
   */
  private get isInDoubt(): boolean {
    return !!this.currentRefusal && !this.isConsumed
  }

  /**
   * Forgets a refusal by the broker of an earlier connection
   * @param held what holds the messages that wait on the new one
   */
  connecting(held: HeldMessages): void {
    this.currentRefusal = undefined
    this.held = held
  }

  /**
   * Why a message can't be sent yet: it waits if the refusal is temporary, and is rejected otherwise
   * @returns undefined if it can be sent
   */
  refusalFor({
    exchange,
    routingKey,
    isCopy,
    isLastResort
  }: OutgoingRabbitMqMessage): TopologyRefusal | undefined {
    const refusal = this.currentRefusal
    if (!refusal || isLastResort) {
      return undefined
    }
    // A message sent straight to the service queue is returned if that's missing, so it can't be lost. While its node is
    // down, though, RabbitMQ would refuse to keep it.
    const needsQueue = isCopy
      ? this.isInDoubt && routingKey !== this.definition.deadLetterQueueName
      : exchange === DEFAULT_EXCHANGE
        ? this.topology.declaresAtRuntime &&
          refusal.isTemporary &&
          routingKey === refusal.queueName
        : this.topology.isHandled(exchange)
    if (!needsQueue) {
      return undefined
    }
    if (!isCopy && !refusal.isTemporary) {
      return refusal
    }
    return this.stopPeriod.isOverdue
      ? { ...refusal, isTemporary: false, hasStopped: true }
      : { ...refusal, isTemporary: true }
  }

  /**
   * Lengthens the delay of a retry that could fall due before the queue is bound to its exchange, since RabbitMQ would
   * drop it then. Provisioning declares a missing queue before it binds it, and AMQP can't tell whether that's done. When
   * the bus provisioned at startup, it binds the queue itself before the queue counts as found.
   * @param delay how long until the retry falls due, in milliseconds
   * @returns the same delay, unless the queue is missing or was until a moment ago
   */
  delayUntilBound(delay: Milliseconds): Milliseconds {
    if (this.topology.declaresAtRuntime) {
      return delay
    }
    const now = performance.now()
    // While the queue is missing, the retry isn't sent until it's found
    const foundAt = this.currentRefusal ? now : this.foundAt
    return Math.max(delay, foundAt + this.limits.bindingTimeMs - now)
  }

  /**
   * Declares or checks the exchange of a message before it's sent
   * @param messageName the message's `$name`, for the error
   * @param again whether to do it even if it was done before
   * @returns undefined when there's nothing to wait for
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the exchange doesn't exist
   */
  ensureExchange(
    exchange: string,
    messageName: string,
    again: boolean
  ): Promise<void> | undefined {
    if (again) {
      this.topology.forget({ kind: 'exchange', name: exchange })
    }
    // It's declared with the queue, which the message waits for or is rejected by
    return this.currentRefusal && this.topology.isHandled(exchange)
      ? undefined
      : this.topology.ensureExchange(exchange, messageName)
  }

  /**
   * Checks the queue exists. Consuming from a missing queue would make the broker close the transport's channel, so it's
   * checked on another first, even with `verifyResources` off. It needs no more permission than consuming does.
   * @returns why the broker says it can't be used, or undefined if it can
   */
  async check(): Promise<unknown> {
    const [missing] = await this.topology.findMissingResources([
      { kind: 'queue', name: this.definition.queueName }
    ])
    return missing?.error
  }

  /**
   * Checks the queue exists, or declares it with the rest of the topology when the bus provisioned at startup, on a
   * channel of its own
   * @throws ResourcesNotProvisioned if the bus didn't provision at startup and the queue doesn't exist
   * @throws the broker's error if the queue can't be used, such as while its node is down
   */
  async restore(): Promise<void> {
    if (this.topology.declaresAtRuntime) {
      const channel = await this.connection.openCheckChannel()
      try {
        await this.declareOn(channel)
      } finally {
        abandonChannel(channel)
      }
      return
    }
    const { queueName } = this.definition
    const error = await this.check()
    if (error) {
      // It can have been there since it was last missing, without a consumer that would be told it was deleted again
      this.missing()
      throw isQueueUnavailable(error, queueName)
        ? error
        : new ResourcesNotProvisioned('RabbitMqTransport', [
            `RabbitMQ queue ${queueName}`
          ])
    }
    this.accepted()
  }

  /**
   * Declares the topology again when the bus provisioned at startup, in case the broker lost any of it. If the broker
   * refuses it, it's tried again in the background.
   * @param channel the channel to declare it on
   * @throws the broker's error if it's refused
   */
  async declareOn(channel: Channel): Promise<void> {
    try {
      await this.topology.declareAgain(channel)
    } catch (error) {
      if (isRefused(error) && this.connection.recovery.enabled) {
        this.refused(error)
      }
      throw error
    }
    if (this.topology.declaresAtRuntime) {
      this.accepted()
    }
  }

  /**
   * Restores the queue for the consumer. A declare can't tell a queue that's back from a new one, so while it was
   * unavailable, it's checked first: only the old one still has the messages it delivered.
   * @throws as `restore` does
   */
  async restoreForConsumer(): Promise<void> {
    if (this.isUnavailable) {
      const error = await this.check()
      this.isUnavailable = isQueueUnavailable(error, this.definition.queueName)
      if (!error) {
        this.cancelledTags.clear()
      }
    }
    await this.restore()
  }

  /**
   * Called when the consumer couldn't consume again
   */
  consumeFailed(error: unknown): void {
    if (!isChannelLost(error)) {
      this.isUnavailable = isQueueUnavailable(error, this.definition.queueName)
    }
    if (isNotFound(error)) {
      // A quorum queue can still be found for a moment while it's being deleted, so the check before this passed
      this.missing()
    }
  }

  /**
   * Called when consuming starts or ends, and when the transport starts or stops
   */
  consuming(isConsumed: boolean): void {
    this.isConsumed = isConsumed
  }

  /**
   * Called when the consumer starts or stops trying to consume again. It restores the queue for each attempt, so nothing
   * else has to.
   */
  consumerRecovering(isRecovering: boolean): void {
    this.isConsumerRecovering = isRecovering
  }

  /**
   * Called when the broker cancels a consumer, so the queue was probably deleted
   * @param tag the tag of the consumer
   * @param isConsumed whether there's another consumer, as when the transport was stopped and started meanwhile
   */
  consumerCancelled(tag: string, isConsumed: boolean): void {
    this.isConsumed = isConsumed
    this.cancelledTags.add(tag)
    this.isUnavailable = false
    this.missing()
  }

  /**
   * Whether the queue still has a message that isn't settled, or takes it back. Otherwise RabbitMQ would drop it without an
   * error, and doesn't deliver it again if the connection is lost.
   */
  takesBack({ fields }: Message): boolean {
    return !this.cancelledTags.has(fields.consumerTag!) || this.isUnavailable
  }

  /**
   * The queue was deleted, or the node that has it is down
   */
  private missing(): void {
    if (!this.currentRefusal) {
      this.currentRefusal = {
        queueName: this.definition.queueName,
        isTemporary: true
      }
      void this.recover()
    }
  }

  /**
   * The queue is there again, with the rest of the topology if the transport declares it
   */
  private accepted(): void {
    if (!this.currentRefusal) {
      return
    }
    this.currentRefusal = undefined
    this.foundAt = performance.now()
    if (this.refusalLog.reset()) {
      this.logger.info('RabbitMQ topology restored', {
        queueName: this.definition.queueName
      })
    }
    this.held?.recheckHeld()
  }

  /**
   * The broker refused to declare the topology
   */
  private refused(error: Error & { code: number }): void {
    const { queueName } = this.definition
    const wasTemporary = this.currentRefusal?.isTemporary
    const isTemporary = isTemporaryRefusal(error)
    this.currentRefusal = { queueName, isTemporary, error }
    if (wasTemporary !== undefined && wasTemporary !== isTemporary) {
      this.refusalLog.reset()
      this.held?.recheckHeld()
    }
    this.refusalLog.log(
      isTemporary
        ? "RabbitMQ can't declare what the service queue needs, such as because the node that has it is down. Messages this service handles wait to be sent until it can. Trying again"
        : 'RabbitMQ refused to declare what the service queue needs. Messages this service handles are rejected until that is fixed, as they could be lost. Trying again',
      {
        queueName,
        waiting: this.held?.heldCount ?? 0,
        error: serializeError(error)
      }
    )
    void this.recover()
  }

  /**
   * Restores the queue until the broker accepts it, except while the consumer does so
   */
  private async recover(): Promise<void> {
    if (this.isRestoring) {
      return
    }
    this.isRestoring = true
    let attempt = 1
    while (this.currentRefusal && this.connection.isRecoverable) {
      attempt = await this.connection.waitBeforeRecovering(attempt)
      if (
        this.currentRefusal &&
        !this.connection.isClosing &&
        !this.isConsumerRecovering
      ) {
        // Logged when it's refused. Losing the channel is logged on its own.
        await this.restore().catch(() => undefined)
      }
    }
    this.isRestoring = false
  }
}
