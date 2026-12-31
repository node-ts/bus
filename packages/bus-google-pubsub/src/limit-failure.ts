import { MessageFailure, toFailureHeader } from '@node-ts/bus-core'
import { MIN_FULL_PART_BYTES } from './message-attributes'

/**
 * The most attributes the failure of a dead letter is split into
 */
export const MAX_FAILURE_PARTS = 8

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

const sizeOf = (failure: MessageFailure): number =>
  Buffer.byteLength(toFailureHeader(failure))

/**
 * Shortens a failure to fit in a number of attributes: the stack first, then the error's message
 * @param failure the failure, which bus-core limits to a number of characters rather than bytes
 * @param parts how many attributes there's room for
 * @returns the failure, or `undefined` if there's no room for its error's message
 */
export const limitFailure = (
  failure: MessageFailure,
  parts: number
): MessageFailure | undefined => {
  const maxBytes = parts * MIN_FULL_PART_BYTES
  if (sizeOf(failure) <= maxBytes) {
    return failure
  }
  const withError = (error: MessageFailure['error']): MessageFailure => ({
    ...failure,
    error,
    messageId:
      failure.messageId && shorten(failure.messageId, MAX_MESSAGE_ID_BYTES)
  })
  const { stack } = failure.error
  const name = shorten(failure.error.name, MAX_NAME_BYTES)
  const roomForMessage = maxBytes - sizeOf(withError({ name, message: '' }))
  if (roomForMessage < Buffer.byteLength(ELLIPSIS)) {
    return undefined
  }
  const message = shorten(
    failure.error.message,
    Math.min(roomForMessage, MAX_MESSAGE_BYTES)
  )
  const roomForStack =
    maxBytes - sizeOf(withError({ name, message, stack: '' }))
  return withError(
    stack && roomForStack > Buffer.byteLength(ELLIPSIS)
      ? { name, message, stack: shorten(stack, roomForStack) }
      : { name, message }
  )
}
