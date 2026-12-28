import { MessageNotSendable, TransportHeaders } from '@node-ts/bus-core'
import { MessageAttributes } from '@node-ts/bus-messages'

/**
 * Finds a NUL character or half of a surrogate pair in JSON, which `JSON.stringify` always escapes. After an odd number
 * of backslashes, the last one is itself escaped, so what follows is only text that looks like an escape.
 */
const UNSTORABLE_ESCAPE = /(?<!\\)(?:\\\\)*\\u(?:0000|d[89a-f][0-9a-f]{2})/

/**
 * Whether Postgres can store a value as `jsonb`. It refuses text with a NUL character or half of a surrogate pair.
 */
export const isStorable = (value: unknown): boolean =>
  !UNSTORABLE_ESCAPE.test(JSON.stringify(value) ?? '')

const named = (kind: string, values: object = {}): [string, unknown][] =>
  Object.entries(values).map(([name, value]) => [
    `${kind} ${JSON.stringify(name.slice(0, 100))}`,
    { [name]: value }
  ])

/**
 * Checks Postgres can store what a message is sent with
 * @param adapterName the class that stores it
 * @param messageName the `$name` of the message
 * @param attributes the attributes of the message
 * @param headers the headers of the message
 * @param others what else is stored as `jsonb`, by what to call it in the error
 * @throws MessageNotSendable if it can't, naming what it can't store without its value
 */
export const assertStorable = (
  adapterName: string,
  messageName: string,
  attributes: MessageAttributes,
  headers: TransportHeaders,
  others: Record<string, unknown> = {}
): void => {
  if (isStorable([attributes, headers, others])) {
    return
  }
  const { attributes: own, stickyAttributes, ...fields } = attributes
  const [name] = [
    ...Object.entries({ ...others, ...fields }),
    ...named('attribute', own),
    ...named('sticky attribute', stickyAttributes),
    ...named('header', headers)
  ].find(([, value]) => !isStorable(value))!
  throw new MessageNotSendable(
    messageName,
    adapterName,
    `its ${name} has a NUL character or half of a surrogate pair, which Postgres can't store`
  )
}
