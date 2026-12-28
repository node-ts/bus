import { ServiceBusReceivedMessage } from '@azure/service-bus'
import {
  FAILURE_HEADER,
  MessageFailure,
  toFailureHeader
} from '@node-ts/bus-core'
import { FAILED_ATTEMPTS_PROPERTY } from './message-properties'
import { MAX_PROPERTIES_BYTES, sizeInAmqp } from './size-in-amqp'

/**
 * The most bytes the failure of a dead-lettered message takes, which fits in the room `MAX_SENT_PROPERTIES_BYTES`
 * leaves on a message the bus sent. A failure in ASCII, which bus-core has already shortened, fits as it is.
 */
export const MAX_FAILURE_BYTES = 7_000

/**
 * The most bytes of each part of a failure that's too large. The stack gets what they leave.
 */
const MAX_NAME_BYTES = 200
const MAX_MESSAGE_BYTES = 1_000
const MAX_MESSAGE_ID_BYTES = 200

const ELLIPSIS = '…'

/**
 * The bytes text takes in JSON, which escapes some characters, without its quotes
 */
const sizeInJson = (text: string): number =>
  Buffer.byteLength(JSON.stringify(text)) - 2

/**
 * Shortens text to a number of bytes in JSON, between characters
 */
const shorten = (text: string, maxBytes: number): string => {
  if (sizeInJson(text) <= maxBytes) {
    return text
  }
  let left = maxBytes - Buffer.byteLength(ELLIPSIS)
  let end = 0
  for (const character of text) {
    left -= sizeInJson(character)
    if (left < 0) {
      break
    }
    end += character.length
  }
  return `${text.slice(0, end)}${ELLIPSIS}`
}

/**
 * Works out how many bytes a failure takes on a dead-lettered message, which has it as JSON, and the error's name and
 * message again as the dead letter reason and description
 */
export const sizeOfFailure = (failure: MessageFailure): number =>
  Buffer.byteLength(failure.error.name) +
  Buffer.byteLength(failure.error.message) +
  Buffer.byteLength(toFailureHeader(failure))

/**
 * Works out how many bytes there are for the failure of a message that's dead-lettered. The message is measured as
 * Service Bus has it, before `convertProperties`. A replayed dead letter has a failure already, which is replaced.
 * @param message the message as the client delivered it
 * @param queueName the queue it's dead-lettered from, which Service Bus writes on it
 */
export const roomForFailure = (
  message: ServiceBusReceivedMessage,
  queueName: string
): number => {
  // The types say it's always there, but a client without it must not make every message look empty
  const raw: Partial<ServiceBusReceivedMessage['_rawAmqpMessage']> =
    message._rawAmqpMessage ?? message
  return (
    MAX_PROPERTIES_BYTES -
    sizeInAmqp({
      ...raw,
      body: undefined,
      messageAnnotations: {
        ...raw.messageAnnotations,
        'x-opt-deadletter-source': queueName,
        'x-opt-message-state': 0
      },
      applicationProperties: {
        ...raw.applicationProperties,
        [FAILED_ATTEMPTS_PROPERTY]: 0,
        // Empty, but counted as having the longer lengths that text over 255 bytes has
        [FAILURE_HEADER]: Buffer.alloc(3),
        DeadLetterReason: Buffer.alloc(3),
        DeadLetterErrorDescription: Buffer.alloc(3)
      }
    })
  )
}

/**
 * Shortens a failure to fit in a number of bytes: its error's name and message, and the message's id, to a fixed size
 * each, then the stack to what's left. With little room there's no stack, and the message is shortened further.
 * @param failure the failure, which bus-core limits to a number of characters rather than bytes
 * @param maxBytes the most `sizeOfFailure()` of the result can be
 * @returns the failure, or `undefined` if there's no room for any of its error's message
 */
export const limitFailure = (
  failure: MessageFailure,
  maxBytes: number
): MessageFailure | undefined => {
  if (sizeOfFailure(failure) <= maxBytes) {
    return failure
  }
  const withError = (error: MessageFailure['error']): MessageFailure => ({
    ...failure,
    error,
    messageId:
      failure.messageId && shorten(failure.messageId, MAX_MESSAGE_ID_BYTES)
  })
  const { message, stack } = failure.error
  const name = shorten(failure.error.name, MAX_NAME_BYTES)
  // The message is in both the failure and the dead letter description
  const maxMessageBytes = Math.floor(
    (maxBytes - sizeOfFailure(withError({ name, message: '' }))) / 2
  )
  if (maxMessageBytes < Buffer.byteLength(ELLIPSIS)) {
    return undefined
  }
  const error = {
    name,
    message: shorten(message, Math.min(maxMessageBytes, MAX_MESSAGE_BYTES))
  }
  const left =
    maxBytes -
    sizeOfFailure(withError(error)) -
    Buffer.byteLength(',"stack":""')
  return withError(
    stack && left > Buffer.byteLength(ELLIPSIS)
      ? { ...error, stack: shorten(stack, left) }
      : error
  )
}
