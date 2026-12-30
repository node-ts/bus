// #region script
// dead-letters.mts
import type { Message } from '@aws-sdk/client-sqs'
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient
} from '@aws-sdk/client-sqs'

const { DEAD_LETTER_QUEUE = 'dlq' } = process.env
const [action, service, id] = process.argv.slice(2)
if (!(action === 'list' || (/^(replay|delete)$/.test(action ?? '') && id))) {
  throw new Error('Use: list, or <replay | delete> <service> <id | all>')
}

const sqs = new SQSClient()
const urlOf = async (QueueName: string) =>
  (await sqs.send(new GetQueueUrlCommand({ QueueName }))).QueueUrl!
const deadLetters = await urlOf(DEAD_LETTER_QUEUE)
// Fails if there's no such queue, before anything is moved
const destination = action === 'replay' ? await urlOf(service) : undefined

// SQS can't look for a message, so this takes all of them, which hides them for up to 5 minutes
const messages = new Map<string, Message>()
for (;;) {
  const { Messages = [] } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl: deadLetters,
      MaxNumberOfMessages: 10,
      VisibilityTimeout: 300,
      WaitTimeSeconds: 5,
      MessageAttributeNames: ['bus-failure'],
      MessageSystemAttributeNames: ['DeadLetterQueueSourceArn']
    })
  )
  const count = messages.size
  for (const message of Messages) {
    messages.set(message.MessageId!, message)
  }
  if (messages.size === count) break
}

let done = 0
for (const [messageId, message] of messages) {
  const { Body, ReceiptHandle, MessageAttributes, Attributes } = message
  const failure = JSON.parse(
    MessageAttributes?.['bus-failure']?.StringValue ?? '{}'
  )
  // Without a failure, SQS moved the message itself, and says from where
  const from =
    failure.endpoint ?? Attributes?.DeadLetterQueueSourceArn?.split(':').at(-1)

  if (action === 'list') {
    console.log({ id: messageId, service: from, body: Body, failure })
  } else if (from === service && (id === 'all' || id === messageId)) {
    if (destination) {
      await sqs.send(
        new SendMessageCommand({ QueueUrl: destination, MessageBody: Body })
      )
    } else {
      // Printed, since it can't be got back
      console.log({ body: Body, failure })
    }
    await sqs.send(
      new DeleteMessageCommand({ QueueUrl: deadLetters, ReceiptHandle })
    )
    messages.delete(messageId)
    console.log(action, service, messageId)
    done++
  }
}
console.log(`${messages.size + done} dead letters, ${done} changed`)

// Shows the others again
await Promise.all(
  [...messages.values()].map(({ ReceiptHandle }) =>
    sqs.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: deadLetters,
        ReceiptHandle,
        VisibilityTimeout: 0
      })
    )
  )
)
// #endregion script
