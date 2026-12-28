import {
  CoreDependencies,
  FAILURE_HEADER,
  TransportHeaderReserved,
  TransportHeaders,
  TransportMessage
} from '@node-ts/bus-core'
import { MessageAttributeMap, MessageAttributes } from '@node-ts/bus-messages'
import { ConsumeMessage, Options, Message as RabbitMqMessage } from 'amqplib'
import { randomUUID } from 'node:crypto'
import { assertOptionsSendable } from './assert-sendable'
import {
  ABANDONED_DELIVERIES_HEADER,
  DEAD_LETTER_PENDING_HEADER,
  DELIVERY_COUNT_HEADERS,
  DROPPED_HEADERS_HEADER,
  FAILED_ATTEMPTS_HEADER,
  isBrokerHeader
} from './copy-headers'

/**
 * The broker's default exchange, which routes a message to the queue named by its routing key
 */
export const DEFAULT_EXCHANGE = ''

/**
 * A message to send, or a copy of a received one
 */
export interface OutgoingRabbitMqMessage {
  /**
   * The `$name` of the message, for errors and logs. A copy of a message that couldn't be parsed has none.
   */
  messageName?: string
  /**
   * Whether it's a copy of a received message, for errors
   */
  isCopy?: boolean
  /**
   * Whether it's sent even if the topology may be missing, because the message would be lost otherwise
   */
  isLastResort?: boolean
  exchange: string
  routingKey: string
  content: Buffer
  options: Options.Publish
  /**
   * Declares or checks the exchange. Returns undefined when that isn't needed.
   * @param again whether to do it even if it was done before, because the broker says the exchange doesn't exist
   */
  ensureExchange?: (again: boolean) => Promise<void> | undefined
}

/**
 * Carries `sentAt`, because the AMQP `timestamp` property only has second precision
 */
const SENT_AT_HEADER = 'sentAt'

/**
 * The AMQP headers the transport or the broker writes, which outgoing middleware can't set. The transport reads
 * `x-death` to count attempts, so a value set by a client would break retries.
 */
const RESERVED_HEADERS = new Set([
  'attributes',
  'stickyAttributes',
  SENT_AT_HEADER,
  FAILED_ATTEMPTS_HEADER,
  ABANDONED_DELIVERIES_HEADER,
  FAILURE_HEADER,
  DROPPED_HEADERS_HEADER,
  DEAD_LETTER_PENDING_HEADER
])

/**
 * Checks that no header set by outgoing middleware is one the transport writes itself
 * @throws TransportHeaderReserved if one is
 */
const assertHeadersNotReserved = (headers: TransportHeaders): void => {
  const reservedHeader = Object.keys(headers).find(
    name => RESERVED_HEADERS.has(name) || isBrokerHeader(name)
  )
  if (reservedHeader) {
    throw new TransportHeaderReserved(reservedHeader, 'RabbitMqTransport')
  }
}

/**
 * Writes the attributes and native headers of a message being sent as AMQP properties and headers
 * @throws TransportHeaderReserved if a native header has a name the transport or broker writes
 * @throws MessageNotSendable if amqplib or the broker would refuse them
 */
export const toPublishOptions = (
  messageName: string,
  attributes: MessageAttributes,
  nativeHeaders: TransportHeaders
): Options.Publish => {
  assertHeadersNotReserved(nativeHeaders)
  const options: Options.Publish = {
    correlationId: attributes.correlationId,
    replyTo: attributes.replyTo,
    // The bus always sets a messageId. This only covers the transport being called directly
    messageId: attributes.messageId ?? randomUUID(),
    headers: {
      ...nativeHeaders,
      [SENT_AT_HEADER]: attributes.sentAt,
      attributes: attributes.attributes
        ? JSON.stringify(attributes.attributes)
        : undefined,
      stickyAttributes: attributes.stickyAttributes
        ? JSON.stringify(attributes.stickyAttributes)
        : undefined
    }
  }
  assertOptionsSendable(messageName, options, attributes, nativeHeaders)
  return options
}

/**
 * Reads a received message
 * @param rabbitMessage the message as amqplib delivered it
 * @param messageSerializer the bus' serializer
 * @param retryQueueExchange the exchange that earlier versions counted attempts on (see `getFailedAttempts`)
 * @throws if its content or attributes can't be parsed
 */
export const toTransportMessage = (
  rabbitMessage: ConsumeMessage,
  messageSerializer: CoreDependencies['messageSerializer'],
  retryQueueExchange: string
): TransportMessage<RabbitMqMessage> => {
  const payloadStr = rabbitMessage.content.toString('utf8')
  const payload = messageSerializer.deserialize(payloadStr)

  const sentAt: unknown = rabbitMessage.properties.headers?.[SENT_AT_HEADER]
  const replyTo: unknown = rabbitMessage.properties.replyTo
  const attributes = {
    correlationId: rabbitMessage.properties.correlationId as string | undefined,
    messageId: rabbitMessage.properties.messageId as string | undefined,
    sentAt: typeof sentAt === 'string' ? sentAt : undefined,
    ...(typeof replyTo === 'string' && replyTo ? { replyTo } : {}),
    attributes:
      rabbitMessage.properties.headers &&
      rabbitMessage.properties.headers.attributes
        ? (JSON.parse(
            rabbitMessage.properties.headers.attributes as string
          ) as MessageAttributeMap)
        : {},
    stickyAttributes:
      rabbitMessage.properties.headers &&
      rabbitMessage.properties.headers.stickyAttributes
        ? (JSON.parse(
            rabbitMessage.properties.headers.stickyAttributes as string
          ) as MessageAttributeMap)
        : {}
  } as unknown as MessageAttributes

  return {
    id: rabbitMessage.properties.messageId as string,
    domainMessage: payload,
    raw: rabbitMessage,
    attributes,
    failedAttempts: getFailedAttempts(rabbitMessage, retryQueueExchange),
    abandonedDeliveries: getAbandonedDeliveries(rabbitMessage)
  }
}

/**
 * Counts how many times handling a message has failed before this attempt
 * @param message the message as amqplib delivered it
 * @param retryQueueExchange the exchange that messages returned by earlier versions passed through
 */
export const getFailedAttempts = (
  message: RabbitMqMessage,
  retryQueueExchange: string
): number => {
  const headers = message.properties.headers
  const failedAttempts: unknown = headers?.[FAILED_ATTEMPTS_HEADER]
  // Messages returned by earlier versions were counted by the broker as they passed through the retry exchange.
  // A sender can set either header to anything.
  const deaths: unknown = headers?.['x-death']
  const legacyFailedAttempts: unknown = Array.isArray(deaths)
    ? deaths.find(death => death?.exchange === retryQueueExchange)?.count
    : undefined
  return Math.max(
    0,
    ...[failedAttempts, legacyFailedAttempts].filter((count): count is number =>
      Number.isFinite(count)
    )
  )
}

/**
 * Removes the headers that a quorum queue counts deliveries in from a message that a classic queue delivered. It doesn't
 * write them, so they're the sender's, who could hide that the message was delivered before.
 */
export const dropDeliveryCounts = ({ properties }: RabbitMqMessage): void => {
  for (const name of DELIVERY_COUNT_HEADERS) {
    delete properties.headers?.[name]
  }
}

/**
 * How many deliveries the broker says weren't settled since the message was sent or copied. Each version of RabbitMQ
 * writes one of the headers and leaves the sender's value in the other, so the highest is used: a sender can't hide a
 * delivery. On a first delivery both are the sender's.
 * @returns undefined if the queue doesn't count them, as a classic one doesn't
 */
const getBrokerDeliveryCount = ({
  fields,
  properties
}: RabbitMqMessage): number | undefined => {
  if (!fields.redelivered) {
    return 0
  }
  const counts = DELIVERY_COUNT_HEADERS.map(
    (name): unknown => properties.headers?.[name]
  ).filter((count): count is number => Number.isInteger(count))
  return counts.length ? Math.max(...counts) : undefined
}

/**
 * Whether a message was delivered before by a queue that doesn't count that, so nothing says how often
 */
export const isDeliveryUncounted = (message: RabbitMqMessage): boolean =>
  getBrokerDeliveryCount(message) === undefined

/**
 * Counts how many deliveries in a row ended without the message being settled before this one. When its queue doesn't
 * count them, there was one more than when it was last copied.
 * @param message the message as amqplib delivered it
 */
export const getAbandonedDeliveries = (message: RabbitMqMessage): number => {
  // A sender can set it to anything
  const counted: unknown =
    message.properties.headers?.[ABANDONED_DELIVERIES_HEADER]
  return (
    (Number.isInteger(counted) ? Math.max(0, counted as number) : 0) +
    (getBrokerDeliveryCount(message) ?? 1)
  )
}
