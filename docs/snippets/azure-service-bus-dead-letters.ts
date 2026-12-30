// #region script
// dead-letters.mts
import type { ServiceBusReceivedMessage } from '@azure/service-bus'
import { ServiceBusClient } from '@azure/service-bus'
import { randomUUID } from 'node:crypto'

const {
  SERVICE_BUS_CONNECTION_STRING,
  DEAD_LETTER_QUEUE = 'dead-letter',
  MAX_DELIVERY_COUNT = '10'
} = process.env
const [action, service, id] = process.argv.slice(2)
if (
  !SERVICE_BUS_CONNECTION_STRING ||
  !(action === 'list' || (/^(replay|delete)$/.test(action ?? '') && id))
) {
  throw new Error(
    'Set SERVICE_BUS_CONNECTION_STRING, then: list, or <replay | delete> <service> <id | all>'
  )
}

const client = new ServiceBusClient(SERVICE_BUS_CONNECTION_STRING)
const receiver = client.createReceiver(DEAD_LETTER_QUEUE, {
  skipParsingBodyAsJson: true
})

// Peeking changes nothing
const messages: ServiceBusReceivedMessage[] = []
for (;;) {
  const next = await receiver.peekMessages(100)
  if (next.length === 0) break
  messages.push(...next)
}

const idOf = (message: ServiceBusReceivedMessage) =>
  String(message.sequenceNumber)
const failureOf = (message: ServiceBusReceivedMessage) =>
  JSON.parse(String(message.applicationProperties?.['bus-failure'] ?? '{}'))
// Without a failure, Service Bus moved the message itself, and says from where
const serviceOf = (message: ServiceBusReceivedMessage) =>
  failureOf(message).endpoint ?? message.deadLetterSource

const chosen = new Set<string>()
for (const message of messages) {
  if (action === 'list') {
    console.log({
      id: idOf(message),
      service: serviceOf(message),
      body: String(message.body),
      failure: failureOf(message)
    })
  } else if (
    serviceOf(message) === service &&
    (id === 'all' || id === idOf(message))
  ) {
    chosen.add(idOf(message))
  }
}
console.log(`${messages.length} dead letters, ${chosen.size} to change`)

// Service Bus only gives out messages from the front, so the others are held until it's done, then put back. Each time
// counts as a delivery, and one that reaches the queue's maxDeliveryCount is moved out of it.
if (
  chosen.size > 0 &&
  messages.some(
    message =>
      !chosen.has(idOf(message)) &&
      (message.deliveryCount ?? 0) >= Number(MAX_DELIVERY_COUNT) - 2
  )
) {
  await client.close()
  throw new Error(
    `Nothing was changed. Raise the maxDeliveryCount of ${DEAD_LETTER_QUEUE} first, and set MAX_DELIVERY_COUNT to it`
  )
}
const others: ServiceBusReceivedMessage[] = []
const sender = client.createSender(service ?? DEAD_LETTER_QUEUE)
try {
  while (chosen.size > 0) {
    const [message] = await receiver.receiveMessages(1, {
      maxWaitTimeInMs: 10_000
    })
    if (!message) break
    if (!chosen.delete(idOf(message))) {
      others.push(message)
      continue
    }
    if (action === 'replay') {
      const { body, contentType, subject, correlationId, replyTo } = message
      const {
        'bus-failure': _failure,
        DeadLetterReason: _reason,
        DeadLetterErrorDescription: _description,
        ...applicationProperties
      } = message.applicationProperties ?? {}
      await sender.sendMessages({
        body,
        contentType,
        subject,
        correlationId,
        replyTo,
        applicationProperties,
        // Duplicate detection could drop one it has seen. The bus keeps its own in applicationProperties.
        messageId: randomUUID()
      })
    } else {
      // Printed, since it can't be got back
      console.log(String(message.body), message.applicationProperties)
    }
    // Only removed once Service Bus has the copy
    await receiver.completeMessage(message)
    console.log(action, service, idOf(message))
  }
} finally {
  for (const message of others) {
    await receiver.abandonMessage(message)
  }
  await client.close()
  if (chosen.size > 0) console.log(`Not found any more: ${[...chosen]}`)
}
// #endregion script
