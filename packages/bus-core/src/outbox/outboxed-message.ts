import { MessageAttributes } from '@node-ts/bus-messages'
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import {
  OutgoingContext,
  OutgoingMessageDropped,
  OutgoingMessageDropReason,
  OutgoingPublishContext,
  OutgoingReplyContext,
  OutgoingSendContext
} from '../middleware'
import { OutgoingMessage } from '../outgoing-message'
import { Serializer } from '../serialization'
import { UnitOfWorkScope } from './unit-of-work-context'

/**
 * A message buffered in a handler's outbox, as the outgoing middleware left it, with what settles its `dispatched`
 * promise, the async context it was sent in, and when it's due if it's sent later
 */
export type OutboxedMessage = OutgoingContext & {
  settle: PromiseWithResolvers<void>
  runInSendContext: <T>(fn: () => T) => T
  dueAt?: Date
  /**
   * The handler call or workflow instance that sent it, if one did
   */
  sentBy?: UnitOfWorkScope
}

/**
 * An outgoing message that's stored in the persistence until it's due
 */
export type DelayedMessage = Exclude<OutboxedMessage, { kind: 'reply' }> & {
  dueAt: Date
}

// Replies are never delayed, since reply() rejects deliverAfter and deliverAt
export const isDelayed = (
  outgoingMessage: OutboxedMessage
): outgoingMessage is DelayedMessage =>
  outgoingMessage.dueAt !== undefined && outgoingMessage.kind !== 'reply'

/**
 * An outgoing context before the bus adds its `dispatched` promise, which is also what the transport is called with
 */
export type OutgoingDraft =
  | Omit<OutgoingSendContext, 'dispatched'>
  | Omit<OutgoingPublishContext, 'dispatched'>
  | Omit<OutgoingReplyContext, 'dispatched'>

/**
 * Copies an outgoing message as the outgoing middleware left it when it called `next()`, so changes a middleware
 * makes after `next()` never reach the transport, whether the message is sent straight away or buffered
 */
export const snapshotOutgoing = (
  context: OutgoingContext,
  settle: OutboxedMessage['settle']
): OutboxedMessage => ({
  ...context,
  settle,
  runInSendContext: AsyncLocalStorage.snapshot(),
  attributes: {
    ...context.attributes,
    attributes: { ...context.attributes.attributes },
    stickyAttributes: { ...context.attributes.stickyAttributes }
  },
  headers: { ...context.headers }
})

/**
 * Resolves the `dispatched` promises of messages once `handOff` has sent or stored them, or rejects them with its
 * error, which is rethrown
 */
export const settleDispatched = async (
  outgoingMessages: Pick<OutboxedMessage, 'settle'>[],
  handOff: Promise<void>
): Promise<void> => {
  try {
    await handOff
  } catch (error) {
    outgoingMessages.forEach(m => m.settle.reject(error))
    throw error
  }
  outgoingMessages.forEach(m => m.settle.resolve())
}

/**
 * Splits messages to store into the first with each `messageId` and the later copies, which a store would skip
 * @returns the messages to store, and the copies to drop as duplicates
 */
export const splitRepeatedIds = <TMessage extends OutboxedMessage>(
  outgoingMessages: TMessage[]
): { unique: TMessage[]; repeated: TMessage[] } => {
  const seen = new Set<string>()
  const unique: TMessage[] = []
  const repeated: TMessage[] = []
  outgoingMessages.forEach(m => {
    const id = m.attributes.messageId
    if (id !== undefined && seen.has(id)) {
      repeated.push(m)
    } else {
      if (id !== undefined) {
        seen.add(id)
      }
      unique.push(m)
    }
  })
  return { unique, repeated }
}

/**
 * Rejects the `dispatched` promise of a message that won't be sent
 */
export const dropOutgoing = (
  outgoingMessage: Pick<OutboxedMessage, 'message' | 'settle'>,
  reason: OutgoingMessageDropReason,
  cause?: unknown
): void =>
  outgoingMessage.settle.reject(
    new OutgoingMessageDropped(outgoingMessage.message.$name, reason, cause)
  )

/**
 * Converts a buffered message to the plain JSON the persistence stores
 * @param serializer the serializer of the bus
 * @param dueAt when it can be sent
 * @param leaseMs how long only this process may send it, for a message it sends straight away
 */
export const toOutgoingMessage = (
  outboxedMessage: OutboxedMessage,
  serializer: Serializer,
  dueAt: Date,
  leaseMs?: number
): OutgoingMessage => {
  const { kind, message, attributes, headers } = outboxedMessage
  return {
    id: attributes.messageId || randomUUID(),
    kind,
    message: serializer.toPlain(message),
    attributes: serializer.toPlain(attributes) as MessageAttributes,
    headers: { ...headers },
    dueAt,
    ...(outboxedMessage.kind === 'reply'
      ? { destination: outboxedMessage.destination }
      : {}),
    ...(leaseMs === undefined ? {} : { leaseMs })
  }
}
