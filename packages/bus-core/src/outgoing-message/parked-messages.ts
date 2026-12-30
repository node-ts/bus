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
 * The most messages replayed or removed at once. Each that's replayed may still hang until it times out, and only a few
 * are sent at a time, so more would hold up the messages that are sent after them.
 */
const MAX_CHANGED = 100

/**
 * Lets an operator act on the messages that are parked in a bus' persistence, as the methods of `BusInstance` describe
 */
export class ParkedMessages {
  constructor(
    private readonly persistence: Persistence,
    private readonly logger: Logger
  ) {}

  async list({
    limit = DEFAULT_LIST_LIMIT,
    ...query
  }: ListParkedMessagesOptions): Promise<ParkedOutgoingMessage[]> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ParkedMessagesOptionsInvalid(
        "limit isn't a whole number of 1 or more",
        'Pass a limit of 1 or more, or leave it out to get up to 100.'
      )
    }
    return this.store().listParkedOutgoingMessages({ ...query, limit })
  }

  async replay(selection: ParkedMessagesSelection): Promise<string[]> {
    const ids = idsOf(selection)
    const replayed = await this.store().replayParkedOutgoingMessages(ids)
    this.logger.info('Replayed parked messages', { messageIds: replayed })
    return replayed
  }

  async remove(selection: ParkedMessagesSelection): Promise<string[]> {
    const ids = idsOf(selection)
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

/**
 * @throws ParkedMessagesOptionsInvalid if there are too many
 */
const idsOf = ({ ids }: ParkedMessagesSelection): string[] => {
  if (ids.length > MAX_CHANGED) {
    throw new ParkedMessagesOptionsInvalid(
      `${ids.length} ids were given, and the most is ${MAX_CHANGED}`,
      `Change up to ${MAX_CHANGED} messages at once. Check that those you replayed are sent before you replay more.`
    )
  }
  return ids
}
