import {
  OutgoingMessage,
  OutgoingMessageRefusal,
  ParkedOutgoingMessage,
  ParkedOutgoingMessagesQuery
} from '@node-ts/bus-core'
import { Collection, Filter } from 'mongodb'
import { encodeKey } from './key-encoding'
import { OutgoingMessageDocument } from './outgoing-message-document'

/**
 * The `availableAt` of a parked message: the latest time a `Date` holds, which claims never reach
 */
const NEVER = new Date(8.64e15)

const ALL_KINDS: OutgoingMessage['kind'][] = ['send', 'publish', 'reply']

const MESSAGE_NAME_FIELD = encodeKey('$name')

/**
 * Matches messages that are parked. One can also be due at the same time as `NEVER`, if it was sent with that
 * `deliverAt`, but it has no `parkedAt`. The kinds let it use the `{ kind, availableAt }` index.
 */
const PARKED: Filter<OutgoingMessageDocument> = {
  kind: { $in: ALL_KINDS },
  availableAt: NEVER,
  'failure.parkedAt': { $exists: true }
}

/**
 * Counts a refusal of a claimed message, parks the message if it reaches the limit, and returns whether it did
 */
const recordRefusal = async (
  outgoingMessages: Collection<OutgoingMessageDocument>,
  { id, attempts, error }: OutgoingMessageRefusal,
  parkAfterRefusals: number
): Promise<boolean> => {
  const reachesLimit = { $gte: ['$failure.refusals', parkAfterRefusals] }
  const result = await outgoingMessages.findOneAndUpdate(
    // Matching the attempts leaves a message alone if another process has claimed it since
    { _id: { $eq: id }, attempts, availableAt: { $ne: NEVER } },
    [
      {
        $set: {
          failure: {
            refusals: { $add: [{ $ifNull: ['$failure.refusals', 0] }, 1] },
            // So that text that starts with $ isn't read as a field path
            error: {
              name: { $literal: error.name },
              message: { $literal: error.message }
            },
            refusedAt: '$$NOW'
          }
        }
      },
      {
        $set: {
          'failure.parkedAt': { $cond: [reachesLimit, '$$NOW', '$$REMOVE'] },
          availableAt: { $cond: [reachesLimit, NEVER, '$availableAt'] }
        }
      }
    ],
    {
      returnDocument: 'after',
      projection: { 'failure.parkedAt': 1 },
      includeResultMetadata: true
    }
  )
  return result?.value?.failure?.parkedAt !== undefined
}

/**
 * Counts refusals of claimed messages, each in an update of its own, parks those that reach the limit, and returns their
 * ids
 * @throws the first error if any update fails, once they've all ended, so that the caller can read what they parked
 */
export const recordRefusals = async (
  outgoingMessages: Collection<OutgoingMessageDocument>,
  refusals: OutgoingMessageRefusal[],
  parkAfterRefusals: number
): Promise<string[]> => {
  const updates = refusals.map(async refusal =>
    recordRefusal(outgoingMessages, refusal, parkAfterRefusals)
  )
  await Promise.allSettled(updates)
  const parked = await Promise.all(updates)
  return refusals.filter((_, index) => parked[index]).map(({ id }) => id)
}

/**
 * Reads a page of the parked messages, ordered by id, without their bodies, attributes and addresses
 */
export const findParkedMessages = async (
  outgoingMessages: Collection<OutgoingMessageDocument>,
  { ids, messageName, limit, after }: ParkedOutgoingMessagesQuery
): Promise<ParkedOutgoingMessage[]> => {
  const messageNamePath = `message.${MESSAGE_NAME_FIELD}`
  const documents = await outgoingMessages
    .find(
      {
        ...PARKED,
        ...((ids ?? after) && {
          _id: { ...(ids && { $in: ids }), ...(after && { $gt: after }) }
        }),
        ...(messageName !== undefined && {
          [messageNamePath]: { $eq: messageName }
        })
      },
      {
        sort: { _id: 1 },
        limit,
        projection: {
          [messageNamePath]: 1,
          kind: 1,
          dueAt: 1,
          attempts: 1,
          failure: 1
        }
      }
    )
    .toArray()
  return documents.map(({ _id, message, kind, dueAt, attempts, failure }) => ({
    id: _id,
    messageName: (message as Record<string, string>)[MESSAGE_NAME_FIELD],
    kind,
    dueAt,
    parkedAt: failure!.parkedAt!,
    refusals: failure!.refusals,
    attempts,
    error: failure!.error
  }))
}

/**
 * Changes each message of `ids` that's parked, and returns the ids of those it changed
 */
const changeParked = async (
  ids: string[],
  change: (parked: Filter<OutgoingMessageDocument>) => Promise<boolean>
): Promise<string[]> => {
  const uniqueIds = [...new Set(ids)]
  const changed = await Promise.all(
    uniqueIds.map(async id => change({ ...PARKED, _id: { $eq: id } }))
  )
  return uniqueIds.filter((_, index) => changed[index])
}

/**
 * Makes parked messages claimable straight away, by the database's clock, forgets their refusals, and returns the ids of
 * those that were parked
 */
export const replayParkedMessages = async (
  outgoingMessages: Collection<OutgoingMessageDocument>,
  ids: string[]
): Promise<string[]> =>
  changeParked(ids, async parked => {
    const { modifiedCount } = await outgoingMessages.updateOne(parked, [
      { $set: { availableAt: '$$NOW' } },
      { $unset: 'failure' }
    ])
    return modifiedCount === 1
  })

/**
 * Deletes parked messages, and returns the ids of those that were parked
 */
export const deleteParkedMessages = async (
  outgoingMessages: Collection<OutgoingMessageDocument>,
  ids: string[]
): Promise<string[]> =>
  changeParked(ids, async parked => {
    const { deletedCount } = await outgoingMessages.deleteOne(parked)
    return deletedCount === 1
  })
