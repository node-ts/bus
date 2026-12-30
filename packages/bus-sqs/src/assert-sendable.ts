import { MessageNotSendable } from '@node-ts/bus-core'
import type { SnsMessageAttributeMap } from './sqs-message-attributes'

/**
 * The most bytes an SNS topic accepts by default, message attributes included
 */
export const DEFAULT_MAX_MESSAGE_SIZE = 262_144

/**
 * The most bytes an SQS message can have
 */
const MAX_SQS_MESSAGE_SIZE = 1_048_576

const MAX_ATTRIBUTE_NAME_LENGTH = 256

/**
 * The most characters the subject of an SNS message can have, which the transport sets to the message's `$name`
 */
const MAX_SUBJECT_LENGTH = 99

/**
 * Letters, digits, `_`, `-` and periods, with no period at either end or next to another
 */
const ATTRIBUTE_NAME = /^[\w-]+(\.[\w-]+)*$/

/**
 * Half of a pair that JavaScript writes a character over #xFFFF as, or one that's missing its other half
 */
const SURROGATE = /[\ud800-\udfff]/

/**
 * The characters SQS refuses in a body or an attribute that JSON doesn't escape
 */
const NONCHARACTER = /[\ufffe\uffff]/

const MAX_QUOTED_LENGTH = 100

const MAX_MESSAGE_SIZE_HELP =
  "By default, an SNS topic accepts 256 KiB, message attributes included. If you've raised the MaximumMessageSize of every topic the service sends to, set maxMessageSize to the same in the transport's configuration. Otherwise store large data elsewhere, such as in S3, and send a reference to it. Sticky attributes and the correlation id are copied from the message being handled, so its sender may have set large ones."

/**
 * Quotes a name for an error. Whoever sent the message being handled may have chosen it, so it's shortened, and
 * control characters are escaped. So are those SQS refuses, or it wouldn't take the error on a dead letter.
 */
const quote = (name: string): string =>
  JSON.stringify(
    name.length > MAX_QUOTED_LENGTH
      ? `${name.slice(0, MAX_QUOTED_LENGTH)}…`
      : name
  )
    .replaceAll('\ufffe', '\\ufffe')
    .replaceAll('\uffff', '\\uffff')

/**
 * Describes an SNS message attribute as what the bus wrote it from
 */
const describeAttribute = (name: string): string => {
  if (name.startsWith('stickyAttributes.')) {
    return `its sticky attribute ${quote(name.slice('stickyAttributes.'.length))}`
  }
  if (name.startsWith('attributes.')) {
    return `its attribute ${quote(name.slice('attributes.'.length))}`
  }
  return ['correlationId', 'messageId', 'sentAt', 'replyTo'].includes(name)
    ? `its ${name}`
    : `its header ${quote(name)}`
}

/**
 * Names the largest attribute of a message that's too large, unless its body is larger
 */
const describeLargest = (
  body: string,
  attributes: SnsMessageAttributeMap
): string => {
  const [largest] = Object.entries(attributes)
    .map(([name, { StringValue }]) => ({
      name,
      size: name.length + (StringValue ?? '').length
    }))
    .sort((a, b) => b.size - a.size)
  return `. The largest part is ${largest && largest.size > body.length ? describeAttribute(largest.name) : 'its body'}`
}

const notSendable = (
  messageName: string,
  problem: string,
  help?: string
): MessageNotSendable =>
  new MessageNotSendable(messageName, 'SqsTransport', problem, help)

/**
 * Checks what SNS refuses about the name of a message attribute
 * @returns what's wrong with it, or `undefined`
 */
const findNameProblem = (name: string): string | undefined => {
  if (name.length > MAX_ATTRIBUTE_NAME_LENGTH) {
    return `the name of ${describeAttribute(name)} is ${name.length} characters with its prefix, and the most SNS allows is ${MAX_ATTRIBUTE_NAME_LENGTH}`
  }
  return ATTRIBUTE_NAME.test(name)
    ? undefined
    : `the name of ${describeAttribute(name)} isn't one SNS allows. It can only have letters, digits, "_", "-" and single periods between them`
}

/**
 * Checks what SNS refuses about the value of a message attribute
 * @returns what's wrong with it, or `undefined`
 */
const findValueProblem = (
  name: string,
  { DataType: type, StringValue: text }: SnsMessageAttributeMap[string]
): string | undefined => {
  if (!text) {
    return `${describeAttribute(name)} is empty, which SNS doesn't allow`
  }
  if (type === 'Number' && !Number.isFinite(Number(text))) {
    return `${describeAttribute(name)} is a number SNS doesn't allow, such as NaN or Infinity`
  }
  return SURROGATE.test(text)
    ? `${describeAttribute(name)} has a character over #xFFFF, such as an emoji, or half of one, which SNS doesn't allow in an attribute`
    : undefined
}

/**
 * Gets how many bytes of the most that SNS accepts a message uses
 * @param body the serialized message
 * @param attributes the SNS message attributes it's published with
 */
export const getPublishedSize = (
  body: string,
  attributes: SnsMessageAttributeMap
): number =>
  Object.entries(attributes).reduce(
    (size, [name, { DataType, StringValue }]) =>
      size +
      Buffer.byteLength(name) +
      Buffer.byteLength(DataType!) +
      Buffer.byteLength(StringValue!),
    Buffer.byteLength(body)
  )

/**
 * Checks SNS accepts a message, so that one it always refuses isn't stored and retried for ever
 * @param messageName the `$name` of the message
 * @param body the serialized message
 * @param attributes the SNS message attributes it's published with
 * @param maxMessageSize the most bytes the topic accepts
 * @throws MessageNotSendable if SNS would refuse it
 */
export const assertPublishable = (
  messageName: string,
  body: string,
  attributes: SnsMessageAttributeMap,
  maxMessageSize: number
): void => {
  if (messageName.length > MAX_SUBJECT_LENGTH) {
    throw notSendable(
      messageName,
      `its $name is ${messageName.length} characters, and the most SNS allows is ${MAX_SUBJECT_LENGTH}`,
      "The transport publishes a message with its $name as the subject. Shorten the static NAME of the message's class, and its $name."
    )
  }
  for (const [name, attribute] of Object.entries(attributes)) {
    const problem = findNameProblem(name) ?? findValueProblem(name, attribute)
    if (problem) {
      throw notSendable(messageName, problem)
    }
  }
  const size = getPublishedSize(body, attributes)
  if (size > maxMessageSize) {
    throw notSendable(
      messageName,
      `it's ${size} bytes with its attributes, and the most is ${maxMessageSize}${describeLargest(body, attributes)}`,
      MAX_MESSAGE_SIZE_HELP
    )
  }
}

/**
 * Checks SQS accepts a reply, which is sent straight to a queue. Its attributes are part of its JSON body, so the rules
 * SNS has for them don't apply.
 * @param messageName the `$name` of the reply
 * @param body the body of the SQS message
 * @param message the serialized reply in the body
 * @param attributes the attributes in the body, to name the one at fault
 * @throws MessageNotSendable if SQS would refuse it
 */
export const assertReplySendable = (
  messageName: string,
  body: string,
  message: string,
  attributes: SnsMessageAttributeMap
): void => {
  if (NONCHARACTER.test(body)) {
    const attribute = Object.entries(attributes).find(
      ([name, { StringValue }]) =>
        NONCHARACTER.test(name) || NONCHARACTER.test(StringValue ?? '')
    )
    throw notSendable(
      messageName,
      `${attribute ? describeAttribute(attribute[0]) : 'its body'} has the character #xFFFE or #xFFFF, which SQS doesn't allow`
    )
  }
  const size = Buffer.byteLength(body)
  if (size > MAX_SQS_MESSAGE_SIZE) {
    throw notSendable(
      messageName,
      `it's ${size} bytes with its attributes, and the most SQS allows is ${MAX_SQS_MESSAGE_SIZE}${describeLargest(message, attributes)}`
    )
  }
}

/**
 * What SNS can call invalid that comes from the transport's configuration or the topic's, such as a FIFO topic, so it
 * says nothing about the message. It's named at the start of the error.
 */
const CONFIGURATION_ERROR =
  /^Invalid parameter: (TopicArn|TargetArn|The MessageGroupId|The topic)\b/

/**
 * Whether SNS refused a message for what's in it, however often it's published
 */
export const isRefusedBySns = (error: unknown): boolean => {
  const { name, message } = (error ?? {}) as Partial<Error>
  return (
    /^InvalidParameter(Value)?(Exception)?$/.test(name ?? '') &&
    !CONFIGURATION_ERROR.test(message ?? '')
  )
}

/**
 * Wraps the error of a message that SNS or SQS refused for what's in it, which the checks didn't catch. What AWS says could
 * quote a value, and the message of this error is stored and shown to operators, so only AWS' name for it is used.
 * @param service which of them refused it
 */
export const toNotSendable = (
  messageName: string,
  service: 'SNS' | 'SQS',
  error: unknown
): MessageNotSendable =>
  Object.assign(
    notSendable(
      messageName,
      `${service} refused it as invalid (${(error as Error).name})`
    ),
    { cause: error }
  )
