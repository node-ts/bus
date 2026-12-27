import { MessageFailure, toFailureHeader } from '@node-ts/bus-core'

/**
 * The most bytes the failure of a dead-lettered message takes. It has to fit in the room `MAX_SENT_PROPERTIES_BYTES`
 * leaves, or Service Bus refuses to dead-letter the message and delivers it again, for ever. A failure in ASCII, which
 * bus-core has already shortened, fits as it is.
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
 * Shortens a failure to fit in a number of bytes: its error's name and message, and the message's id, to a fixed size
 * each, then the stack to what's left, or none if there's no room for it
 * @param failure the failure, which bus-core limits to a number of characters rather than bytes
 * @param maxBytes the most `sizeOfFailure()` of the result can be. The result can be larger if it's under 3,000, since
 * only the stack makes way for the rest.
 */
export const limitFailure = (
  failure: MessageFailure,
  maxBytes: number
): MessageFailure => {
  if (sizeOfFailure(failure) <= maxBytes) {
    return failure
  }
  const { name, message, stack } = failure.error
  const withoutStack: MessageFailure = {
    ...failure,
    error: {
      name: shorten(name, MAX_NAME_BYTES),
      message: shorten(message, MAX_MESSAGE_BYTES)
    },
    messageId:
      failure.messageId && shorten(failure.messageId, MAX_MESSAGE_ID_BYTES)
  }
  const left =
    maxBytes - sizeOfFailure(withoutStack) - Buffer.byteLength(',"stack":""')
  return stack && left > Buffer.byteLength(ELLIPSIS)
    ? {
        ...withoutStack,
        error: { ...withoutStack.error, stack: shorten(stack, left) }
      }
    : withoutStack
}
