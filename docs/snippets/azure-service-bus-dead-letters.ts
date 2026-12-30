// #region script
// dead-letters.mts: run with `node dead-letters.mts <list | replay | delete> <how many>`
import { ServiceBusClient } from '@azure/service-bus'

const queue = 'reservations-service'
const [action, count] = process.argv.slice(2)

const client = new ServiceBusClient(process.env.SERVICE_BUS_CONNECTION_STRING!)
const receiver = client.createReceiver(`${queue}-dead-letter`, {
  skipParsingBodyAsJson: true
})
const sender = client.createSender(queue)

if (action === 'list') {
  // Peeking changes nothing
  for (const message of await receiver.peekMessages(Number(count))) {
    console.log(
      message.enqueuedTimeUtc,
      String(message.body),
      message.applicationProperties?.['bus-failure'] ?? 'no bus-failure'
    )
  }
} else if (action === 'replay' || action === 'delete') {
  // One at a time, from the oldest, so that the others stay as they are
  for (let done = 0; done < Number(count); done++) {
    const [message] = await receiver.receiveMessages(1, {
      maxWaitTimeInMs: 5_000
    })
    if (!message) break
    if (action === 'replay') {
      const { body, contentType, subject, messageId, correlationId, replyTo } =
        message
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
        messageId,
        correlationId,
        replyTo,
        applicationProperties
      })
    }
    await receiver.completeMessage(message)
    console.log(action, String(message.body))
  }
}

await client.close()
// #endregion script
