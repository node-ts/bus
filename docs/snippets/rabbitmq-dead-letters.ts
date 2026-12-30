// #region script
// dead-letters.mts
import type { GetMessage } from 'amqplib'
import { connect } from 'amqplib'

const { RABBITMQ_URL, DEAD_LETTER_QUEUE = 'dead-letter' } = process.env
const [action, service, id] = process.argv.slice(2)
if (
  !RABBITMQ_URL ||
  !(action === 'list' || (/^(replay|delete)$/.test(action ?? '') && id))
) {
  throw new Error(
    'Set RABBITMQ_URL, then: list, or <replay | delete> <service> <id | all>'
  )
}

const connection = await connect(RABBITMQ_URL)
const channel = await connection.createConfirmChannel()
if (action === 'replay') {
  // Fails if there's no such queue, before anything is moved
  await channel.checkQueue(service)
}

// RabbitMQ can't look for a message, so this takes all of them, and puts back those that it doesn't change
const messages: GetMessage[] = []
const { messageCount } = await channel.checkQueue(DEAD_LETTER_QUEUE)
while (messages.length < messageCount) {
  const message = await channel.get(DEAD_LETTER_QUEUE)
  if (!message) break
  messages.push(message)
}

let done = 0
for (const message of messages) {
  const { headers = {}, messageId } = message.properties
  const failure = JSON.parse(headers['bus-failure'] ?? '{}')
  // Without a failure, RabbitMQ moved the message itself, and says from where
  const from = failure.endpoint ?? headers['x-last-death-queue']
  const body = message.content.toString()

  if (action === 'list') {
    console.log({ id: messageId, service: from, body, failure })
  } else if (from === service && (id === 'all' || id === messageId)) {
    if (action === 'replay') {
      const kept = Object.entries(headers).filter(
        ([name]) =>
          !/^(bus-failure|x-death|x-(first|last)-death-.+|x-(delivery|acquired)-count)$/.test(
            name
          )
      )
      channel.sendToQueue(service, message.content, {
        ...message.properties,
        headers: Object.fromEntries(kept),
        persistent: true,
        userId: undefined,
        expiration: undefined
      })
      // Only removed once RabbitMQ has the copy
      await channel.waitForConfirms()
    } else {
      // Printed, since it can't be got back
      console.log({ headers, body })
    }
    channel.ack(message)
    console.log(action, service, messageId)
    done++
    if (id !== 'all') break
  }
}
console.log(`${messages.length} dead letters, ${done} changed`)

channel.nackAll(true)
await channel.close()
await connection.close()
// #endregion script
