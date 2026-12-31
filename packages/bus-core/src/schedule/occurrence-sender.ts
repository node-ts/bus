import { Command, Event } from '@node-ts/bus-messages'
import { OutboxRunner } from '../outbox/outbox-runner'
import { MessageSender } from '../outgoing-message/message-sender'
import { WorkInProgress } from '../service-bus/work-in-progress'
import { Milliseconds } from '../util'
import { hashedUuid } from './hashed-uuid'
import { Schedule } from './schedule'
import { ScheduleState } from './schedule-state'
import { ScheduleStore } from './schedule-store'
import { ScheduledMessages } from './scheduled-messages'

/**
 * The message of an occurrence
 */
interface OccurrenceMessage {
  messageName: string
  messageId: string
  /**
   * Whether outgoing middleware dropped it, by not calling `next()`
   */
  isDropped: boolean
}

/**
 * Sends the message of one occurrence, in a transaction that at most one instance can commit
 */
export class OccurrenceSender {
  /**
   * @param outboxRunner runs transactions, whether or not the bus is configured with `withOutbox()`, and `messageSender` sends
   * in them. Both are the schedules' own.
   * @param assertNotGivenUp throws if the bus was disposed without waiting for this
   */
  constructor(
    private readonly endpoint: string,
    private readonly store: ScheduleStore,
    private readonly messages: ScheduledMessages,
    private readonly outboxRunner: OutboxRunner,
    private readonly messageSender: MessageSender,
    private readonly workInProgress: WorkInProgress,
    private readonly assertNotGivenUp: () => void
  ) {}

  /**
   * Sends the message of an occurrence, unless another instance has
   * @param state the state of the schedule, as it was read
   * @param onEnded called once its transaction has ended, before the message is sent to the broker
   * @param givenUp aborted when it takes too long, which rolls the transaction back. Nothing is sent after that, unless it was
   * being committed.
   * @returns the message, and whether outgoing middleware dropped it, or `undefined` if another instance had sent it. One
   * that's committed but couldn't be sent yet is stored, and a dispatcher sends it.
   * @throws WorkflowStateVersionConflict if the state was saved since it was read
   */
  async send(
    schedule: Schedule,
    state: ScheduleState,
    occurrence: Milliseconds,
    onEnded: () => void,
    givenUp: AbortSignal
  ): Promise<OccurrenceMessage | undefined> {
    const assertNotGivenUp = () => {
      this.assertNotGivenUp()
      givenUp.throwIfAborted()
    }
    const identity = [
      this.endpoint,
      schedule.id,
      new Date(occurrence).toISOString()
    ]
    return this.outboxRunner.runInTransaction(
      async ({ transaction }) => {
        // The database may only have begun it after that, or answer after that below
        assertNotGivenUp()
        // First, so that others wait for this transaction rather than call the function too. It isn't the message's id, or the
        // inbox would skip the message once it's received.
        const isFirst = await transaction!.recordIncomingMessage(
          this.endpoint,
          hashedUuid('occurrence', ...identity)
        )
        if (!isFirst) {
          return undefined
        }
        assertNotGivenUp()
        // The inbox forgets, so this is what a later start goes by
        await this.store.saveSent(schedule, state, occurrence, transaction!)
        assertNotGivenUp()
        const message = await this.workInProgress.runUserCode(() =>
          this.messages.create(schedule, occurrence)
        )
        // With the name, since schedulers of two services may well have the same endpoint name and id
        const messageId = hashedUuid('message', message.$name, ...identity)
        await (schedule.kind === 'send'
          ? this.messageSender.send(message as Command, { messageId })
          : this.messageSender.publish(message as Event, { messageId }))
        const isDropped = !this.outboxRunner.current()!.messages.length
        return { messageName: message.$name, messageId, isDropped }
      },
      assertNotGivenUp,
      onEnded,
      givenUp
    )
  }
}
