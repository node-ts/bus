import { Logger } from '../logger'
import { Persistence } from '../workflow/persistence'
import { ParkedMessagesOptionsInvalid, ParkingNotSupported } from './error'
import { ParkedOutgoingMessage } from './outgoing-message-refusal'
import {
  ListParkedMessagesOptions,
  ParkedMessagesSelection
} from './parked-messages-options'
import { isParkingStore, ParkingStore } from './parking-store'

const DEFAULT_LIST_LIMIT = 100

/**
 * The most messages replayed at once. Each may still hang until it times out, and only a few are sent at a time, so
 * more would hold up the messages that are sent after them.
 */
const MAX_REPLAYED = 100

/**
 * Lets an operator act on the messages that are parked in a bus' persistence
 */
export class ParkedMessages {
  constructor(
    private readonly persistence: Persistence,
    private readonly logger: Logger
  ) {}

  /**
   * Reads a page of them, as `BusInstance.listParkedMessages()` describes
   */
  async list({
    ids,
    messageName,
    limit = DEFAULT_LIST_LIMIT,
    after
  }: ListParkedMessagesOptions): Promise<ParkedOutgoingMessage[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ParkedMessagesOptionsInvalid(
        "limit isn't a whole number of 1 or more",
        'Pass a limit of 1 or more, or leave it out to get up to 100.'
      )
    }
    return this.store().listParkedOutgoingMessages({
      ids,
      messageName,
      limit,
      after
    })
  }

  /**
   * Makes them due again, as `BusInstance.replayParkedMessages()` describes
   */
  async replay({ ids }: ParkedMessagesSelection): Promise<string[]> {
    if (ids.length > MAX_REPLAYED) {
      throw new ParkedMessagesOptionsInvalid(
        `${ids.length} messages were to be replayed at once, and the most is ${MAX_REPLAYED}`,
        `Replay up to ${MAX_REPLAYED} messages, and check that they're sent before you replay more.`
      )
    }
    const replayed = await this.store().replayParkedOutgoingMessages(ids)
    this.logger.info('Replayed parked messages', { messageIds: replayed })
    return replayed
  }

  /**
   * Deletes them, as `BusInstance.removeParkedMessages()` describes
   */
  async remove({ ids }: ParkedMessagesSelection): Promise<string[]> {
    const removed = await this.store().removeParkedOutgoingMessages(ids)
    this.logger.info('Removed parked messages', { messageIds: removed })
    return removed
  }

  private store(): ParkingStore {
    if (!isParkingStore(this.persistence)) {
      throw new ParkingNotSupported(this.persistence.constructor.name)
    }
    return this.persistence
  }
}
