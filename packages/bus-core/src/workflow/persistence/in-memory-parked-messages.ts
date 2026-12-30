import { Message } from '@node-ts/bus-messages'
import {
  OutgoingMessage,
  OutgoingMessageRefusal,
  OutgoingMessageRefusalError,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '../../outgoing-message'

/**
 * How often the transport has refused a stored message, and with what
 */
interface StoredRefusals {
  refusals: number
  error: OutgoingMessageRefusalError
  /**
   * When it was parked, if it is
   */
  parkedAt?: Date
}

/**
 * A stored outgoing message and when its lease ends, if it's been claimed
 */
export interface StoredOutgoingMessage {
  outgoingMessage: OutgoingMessage
  /**
   * When the message can next be claimed: its due time, or the end of its lease once it's been claimed. It's `Infinity`
   * while it's parked.
   */
  availableAt: number
  attempts: number
  failure?: StoredRefusals
}

type StoredOutgoingMessages = Map<string, StoredOutgoingMessage>

const isParked = ({ availableAt }: StoredOutgoingMessage): boolean =>
  availableAt === Infinity

/**
 * Finds the messages among `ids` that are parked, each once
 */
const parkedIds = (stored: StoredOutgoingMessages, ids: string[]): string[] =>
  [...new Set(ids)].filter(id => {
    const message = stored.get(id)
    return !!message && isParked(message)
  })

/**
 * Counts refusals of claimed messages, and parks those that reach the limit
 * @returns the ids of the messages it parked
 */
export const recordRefusals = (
  stored: StoredOutgoingMessages,
  refusals: OutgoingMessageRefusal[],
  parkAfterRefusals: number
): string[] => {
  const parked: string[] = []
  for (const { id, attempts, error } of refusals) {
    const message = stored.get(id)
    if (!message || message.attempts !== attempts || isParked(message)) {
      continue
    }
    message.failure = {
      refusals: (message.failure?.refusals ?? 0) + 1,
      error: { name: error.name, message: error.message }
    }
    if (message.failure.refusals >= parkAfterRefusals) {
      message.failure.parkedAt = new Date()
      message.availableAt = Infinity
      parked.push(id)
    }
  }
  return parked
}

/**
 * Reads a page of the parked messages, ordered by id
 */
export const listParkedMessages = (
  stored: StoredOutgoingMessages,
  { ids, messageName, limit, after }: ParkedOutgoingMessagesQuery
): ParkedOutgoingMessage[] =>
  [...stored.values()]
    .filter(isParked)
    .map(({ outgoingMessage, attempts, failure }): ParkedOutgoingMessage => ({
      id: outgoingMessage.id,
      messageName: (outgoingMessage.message as Message).$name,
      kind: outgoingMessage.kind,
      dueAt: new Date(outgoingMessage.dueAt),
      parkedAt: new Date(failure!.parkedAt!),
      refusals: failure!.refusals,
      attempts,
      error: { ...failure!.error }
    }))
    .filter(
      message =>
        (ids === undefined || ids.includes(message.id)) &&
        (messageName === undefined || message.messageName === messageName) &&
        (after === undefined || message.id > after)
    )
    .sort((a, b) => (a.id < b.id ? -1 : 1))
    .slice(0, limit)

/**
 * Makes parked messages claimable straight away, and forgets their refusals
 * @returns the ids of those that were parked
 */
export const replayParkedMessages = (
  stored: StoredOutgoingMessages,
  ids: string[]
): string[] => {
  const replayed = parkedIds(stored, ids)
  for (const id of replayed) {
    const message = stored.get(id)!
    message.availableAt = Date.now()
    delete message.failure
  }
  return replayed
}

/**
 * Deletes parked messages
 * @returns the ids of those that were parked
 */
export const removeParkedMessages = (
  stored: StoredOutgoingMessages,
  ids: string[]
): string[] => {
  const removed = parkedIds(stored, ids)
  removed.forEach(id => stored.delete(id))
  return removed
}
