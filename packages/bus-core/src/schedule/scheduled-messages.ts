import { Message } from '@node-ts/bus-messages'
import { assertMessageName } from '../outgoing-message/assert-message-name'
import { Transport } from '../transport'
import { Milliseconds } from '../util'
import { summarizeError } from '../util/error-text'
import { randomUUID } from '../util/node-builtins'
import { ScheduledMessageInvalid } from './error'
import { occurrencesFor } from './occurrences-for'
import { Schedule } from './schedule'

/**
 * Creates the messages of a bus' schedules. It calls each function once as the bus is provisioned or initialized, since only
 * that tells which message it returns, and so which topic the bus needs.
 */
export class ScheduledMessages {
  /**
   * What each schedule's function returned then
   */
  private samples: Map<Schedule, Message> | undefined

  constructor(readonly schedules: readonly Schedule[]) {}

  /**
   * Gets the `$name` of each schedule's message
   * @throws ScheduledMessageInvalid if a function throws, or doesn't return a message
   */
  getNames(): string[] {
    return [...this.getSamples().values()].map(({ $name }) => $name)
  }

  /**
   * Checks that the transport would take the messages
   * @throws ScheduledMessageInvalid if it refuses one
   */
  assertSendable(transport: Pick<Transport, 'assertSendable'>): void {
    this.getSamples().forEach((message, { id }) => {
      try {
        transport.assertSendable?.({
          message,
          attributes: {
            messageId: randomUUID(),
            correlationId: randomUUID(),
            sentAt: new Date().toISOString(),
            attributes: {},
            stickyAttributes: {}
          },
          headers: {}
        })
      } catch (error) {
        throw new ScheduledMessageInvalid(
          id,
          `the transport refuses it. ${summarizeError(error)}`,
          error
        )
      }
    })
  }

  /**
   * Creates the message to send for an occurrence
   * @throws ScheduledMessageInvalid if the function throws, or doesn't return a message of the same type as before
   */
  create(schedule: Schedule, occurrence: Milliseconds): Message {
    const { $name } = this.getSamples().get(schedule)!
    const message = createMessage(schedule, occurrence)
    if (message.$name !== $name) {
      // The topic of another wasn't provisioned, nor allowed
      throw new ScheduledMessageInvalid(
        schedule.id,
        `its function returned ${message.$name}, and ${$name} when the bus was initialized`
      )
    }
    return message
  }

  private getSamples(): Map<Schedule, Message> {
    this.samples ??= new Map(
      this.schedules.map(schedule => [
        schedule,
        createMessage(schedule, occurrencesFor(schedule).next(Date.now()))
      ])
    )
    return this.samples
  }
}

const createMessage = (
  schedule: Schedule,
  occurrence: Milliseconds
): Message => {
  let message: Message & { then?: unknown }
  try {
    message = schedule.createMessage({ scheduledFor: new Date(occurrence) })
  } catch (error) {
    throw new ScheduledMessageInvalid(
      schedule.id,
      `its function threw. ${summarizeError(error)}`,
      error
    )
  }
  if (typeof message?.then === 'function') {
    // Its rejection would otherwise end the process
    Promise.resolve(message).catch(() => undefined)
    throw new ScheduledMessageInvalid(
      schedule.id,
      "its function is async. Read what the message's work needs in its handler"
    )
  }
  if (typeof message?.$name !== 'string' || !message.$name) {
    throw new ScheduledMessageInvalid(
      schedule.id,
      "its function didn't return a message"
    )
  }
  try {
    assertMessageName(message)
  } catch (error) {
    throw new ScheduledMessageInvalid(schedule.id, summarizeError(error), error)
  }
  return message
}
