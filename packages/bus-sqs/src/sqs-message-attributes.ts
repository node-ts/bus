import { MessageAttributeValue } from '@aws-sdk/client-sns'
import {
  FAILURE_HEADER,
  TransportHeaderReserved,
  TransportHeaders
} from '@node-ts/bus-core'
import { MessageAttributeMap, MessageAttributes } from '@node-ts/bus-messages'
import { SnsEnvelopeMissing } from './error'

export type SnsMessageAttributeMap = Record<string, MessageAttributeValue>

/**
 * This is the actual message attribute structure returned by SQS. It doesn't exist in the aws-sdk
 */
export interface SqsMessageAttributes {
  [key: string]: { Type: string; Value: string }
}

/**
 * The shape of an SNS message has when it's in the body of an SQS message that spawned from that subscription
 */
export interface SQSMessageBody {
  /**
   * `Notification` for a message published to SNS, or sent straight to a queue by `sendToAddress`
   */
  Type?: string
  /**
   * The `$name` of the message
   */
  Subject?: string
  Message: string
  MessageAttributes: SqsMessageAttributes
}

/**
 * The SNS DataType used for boolean attribute values. SNS has no boolean type, so booleans are sent as a String
 * with a custom type suffix, which SNS allows and passes through to subscribers unchanged.
 */
const BOOLEAN_DATA_TYPE = 'String.boolean'

const toAttributeValue = (
  value: string | number | boolean
): MessageAttributeValue => ({
  DataType:
    typeof value === 'number'
      ? 'Number'
      : typeof value === 'boolean'
        ? BOOLEAN_DATA_TYPE
        : 'String',
  StringValue: value.toString()
})

/**
 * Converts message attributes to SNS message attributes, named `attributes.<key>`, `stickyAttributes.<key>`,
 * `correlationId`, `messageId`, `sentAt` and `replyTo`. Strings, numbers and booleans keep their type, including `false` and `0`. Empty strings,
 * `undefined` and `null` are left out because SNS rejects empty attribute values.
 * @param messageOptions The attributes of the message being sent
 * @returns The SNS message attributes to publish with the message
 */
export function toMessageAttributeMap(
  messageOptions: MessageAttributes
): SnsMessageAttributeMap {
  const map: SnsMessageAttributeMap = {}

  const addAttributes = (
    prefix: string,
    attributes: MessageAttributeMap | undefined
  ) =>
    Object.entries(attributes ?? {}).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        map[`${prefix}.${key}`] = toAttributeValue(value)
      }
    })

  addAttributes('attributes', messageOptions.attributes)
  addAttributes('stickyAttributes', messageOptions.stickyAttributes)

  const topLevelAttributes = {
    correlationId: messageOptions.correlationId,
    messageId: messageOptions.messageId,
    sentAt: messageOptions.sentAt,
    replyTo: messageOptions.replyTo
  }
  Object.entries(topLevelAttributes).forEach(([name, value]) => {
    if (value) {
      // The attributes of a received message are whatever JSON its sender wrote in the envelope
      map[name] = { DataType: 'String', StringValue: String(value) }
    }
  })
  return map
}

/**
 * The SNS message attribute names the transport writes itself, which outgoing middleware can't set as headers.
 * `bus-failure` is written as an SQS message attribute on dead-lettered messages, and is reserved so it can't be
 * confused with one.
 */
const RESERVED_HEADERS = new Set([
  'correlationId',
  'messageId',
  'sentAt',
  'replyTo',
  FAILURE_HEADER
])

/**
 * Checks that no header set by outgoing middleware has a name the transport writes message attributes under
 * @throws TransportHeaderReserved if one does
 */
const assertHeadersNotReserved = (headers: TransportHeaders): void => {
  const reservedHeader = Object.keys(headers).find(
    name =>
      RESERVED_HEADERS.has(name) ||
      name.startsWith('attributes.') ||
      name.startsWith('stickyAttributes.')
  )
  if (reservedHeader) {
    throw new TransportHeaderReserved(reservedHeader, 'SqsTransport')
  }
}

/**
 * Converts the native headers set by outgoing middleware to SNS message attributes, each under its own name, with
 * types mapped as for message attributes. Empty strings are left out because SNS rejects empty attribute values.
 * @param headers The headers set by outgoing middleware
 * @returns The SNS message attributes to publish with the message
 * @throws TransportHeaderReserved if a header is named `correlationId`, `messageId`, `sentAt` or `replyTo`, or starts with
 * `attributes.` or `stickyAttributes.`, which are the names message attributes are written under
 */
export function toHeaderAttributeMap(
  headers: TransportHeaders
): SnsMessageAttributeMap {
  assertHeadersNotReserved(headers)
  const map: SnsMessageAttributeMap = {}
  Object.entries(headers).forEach(([name, value]) => {
    if (value !== '') {
      map[name] = toAttributeValue(value)
    }
  })
  return map
}

/**
 * Converts the attributes and headers of a message being sent to SNS message attributes
 * @throws TransportHeaderReserved if a header has a name message attributes are written under
 */
export const toAttributeMap = (
  attributes: MessageAttributes,
  headers: TransportHeaders = {}
): SnsMessageAttributeMap => ({
  ...toHeaderAttributeMap(headers),
  ...toMessageAttributeMap(attributes)
})

/**
 * Converts SNS message attributes to the `{ Type, Value }` form SNS writes them in when it delivers a message to a
 * subscribed queue
 */
export const toEnvelopeAttributes = (
  attributeMap: SnsMessageAttributeMap
): SqsMessageAttributes =>
  Object.fromEntries(
    Object.entries(attributeMap).map(([name, value]) => [
      name,
      { Type: value.DataType!, Value: value.StringValue! }
    ])
  )

/**
 * Reads the SNS envelope that a bus message is wrapped in from the body of an SQS message
 * @param body the body of the SQS message
 * @returns the envelope, whose `Message` is the serialized bus message
 * @throws SnsEnvelopeMissing if the body isn't an envelope, such as an S3 or EventBridge notification sent straight to
 * the queue, or text that isn't JSON
 * @internal
 */
export const parseSnsEnvelope = (body: string | undefined): SQSMessageBody => {
  let envelope: SQSMessageBody | null
  try {
    envelope = JSON.parse(body ?? '') as SQSMessageBody | null
  } catch {
    // The error of JSON.parse quotes the body
    throw new SnsEnvelopeMissing()
  }
  if (!envelope?.Message || typeof envelope.Message !== 'string') {
    throw new SnsEnvelopeMissing()
  }
  return envelope
}

/**
 * Reads the attributes of a message from those of its SNS envelope
 * @internal
 */
export function fromMessageAttributeMap(
  sqsAttributes: SqsMessageAttributes | undefined
): MessageAttributes {
  const messageOptions: MessageAttributes = {
    attributes: {},
    stickyAttributes: {}
  }

  if (sqsAttributes) {
    messageOptions.correlationId = sqsAttributes.correlationId?.Value
    if (sqsAttributes.messageId) {
      messageOptions.messageId = sqsAttributes.messageId.Value
    }
    if (sqsAttributes.sentAt) {
      messageOptions.sentAt = sqsAttributes.sentAt.Value
    }
    if (sqsAttributes.replyTo) {
      messageOptions.replyTo = sqsAttributes.replyTo.Value
    }

    const attributes: MessageAttributeMap = {}
    const stickyAttributes: MessageAttributeMap = {}

    Object.keys(sqsAttributes).forEach(key => {
      let cleansedKey: string | undefined
      if (key.startsWith('attributes.')) {
        cleansedKey = key.substring('attributes.'.length)
        attributes[cleansedKey] = getAttributeValue(sqsAttributes, key)
      } else if (key.startsWith('stickyAttributes.')) {
        cleansedKey = key.substring('stickyAttributes.'.length)
        stickyAttributes[cleansedKey] = getAttributeValue(sqsAttributes, key)
      }
    })

    messageOptions.attributes = Object.keys(attributes).length ? attributes : {}
    messageOptions.stickyAttributes = Object.keys(stickyAttributes).length
      ? stickyAttributes
      : {}
  }

  return messageOptions
}

function getAttributeValue(
  attributes: SqsMessageAttributes,
  key: string
): string | number | boolean {
  const attribute = attributes[key]
  if (attribute.Type === 'Number') {
    return Number(attribute.Value)
  }
  if (attribute.Type === BOOLEAN_DATA_TYPE) {
    return attribute.Value === 'true'
  }
  return attribute.Value
}
