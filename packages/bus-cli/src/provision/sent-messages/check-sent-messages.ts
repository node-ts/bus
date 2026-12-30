import type { BusInstance } from '@node-ts/bus-core'
import {
  FindSentMessages,
  FoundSentMessages,
  NotFoundReason,
  SentMessagesRequest
} from './find-sent-messages'
import { SentMessage } from './sent-message-finder'

/**
 * What came of comparing the messages a bus' code sends with those the bus knows
 */
export type SentMessageCheck =
  | {
      /**
       * The messages that are sent, but that the bus wasn't told about, so it has no topic or exchange provisioned for them
       */
      unknown: SentMessage[]
    }
  | Exclude<FoundSentMessages, { messages: SentMessage[] }>

/**
 * Finds the messages that the code of a bus sends, but that `provision()` creates no topic or exchange for
 * @param bus the bus that was built from the module
 * @param request the module
 * @param find how to find what its code sends
 * @param isRequired whether to try even when there may be too little memory
 * @returns a function that makes the check, which the bus isn't needed for any more
 * @throws what `bus.provision()` would, if the bus' workflows can't be registered
 */
export const prepareSentMessageCheck = async (
  bus: BusInstance,
  request: SentMessagesRequest,
  find: FindSentMessages,
  isRequired: boolean
): Promise<() => Promise<SentMessageCheck>> => {
  // The module may use a bus-core that's older than this package
  if (typeof bus.getProvisionedMessageNames !== 'function') {
    return async () => ({
      reason: NotFoundReason.CannotTell,
      description:
        'its @node-ts/bus-core is too old. Upgrade it to the version released with this command, or later'
    })
  }
  const names = await bus.getProvisionedMessageNames()
  if (!names) {
    return async () => ({ unknown: [] })
  }
  const known = new Set(names)
  return async () => {
    const found = await find(request, { isRequired })
    return 'messages' in found
      ? { unknown: found.messages.filter(({ name }) => !known.has(name)) }
      : found
  }
}

/**
 * Describes the messages a bus wasn't told about, with where each is sent and how to fix it. It can't know whether
 * something else creates their topics, or that the bus is the one that sends them.
 */
export const describeUnknownMessages = (messages: SentMessage[]): string => {
  const isOne = messages.length === 1
  const width = Math.max(...messages.map(({ name }) => name.length))
  return [
    `The code sends ${isOne ? 'a message' : `${messages.length} messages`} that the bus wasn't told about:`,
    ...messages.map(
      ({ name, sentAt }) =>
        `  ${name.padEnd(width)}  ${sentAt.slice(0, MAX_LOCATIONS).join(', ')}${sentAt.length > MAX_LOCATIONS ? ` and ${sentAt.length - MAX_LOCATIONS} more` : ''}`
    ),
    `No topic or exchange is provisioned for ${isOne ? 'it' : 'them'}, so sending ${isOne ? 'it' : 'them'} fails, unless something else creates one that this service may send to. If this bus sends ${isOne ? 'it' : 'them'}, add ${isOne ? 'it' : 'them'} to withSentMessages() where the bus is configured.`
  ].join('\n')
}

/**
 * How many of the places a message is sent are shown
 */
const MAX_LOCATIONS = 3
