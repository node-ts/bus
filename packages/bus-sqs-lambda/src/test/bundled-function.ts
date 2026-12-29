import { Bus, handlerFor } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { BusSqsLambdaReceiver } from '@node-ts/bus-sqs-lambda'
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda'
import { messageTypes } from './message-types.generated'
import { TestCommand } from './test-command'

/**
 * The Lambda function that the bundling test bundles. It reads AWS_ENDPOINT_URL and the credentials from the
 * environment, as it would in Lambda, and writes the ids of the commands it handles to stdout.
 */
const bus = Bus.configure()
  .withMessageTypes(messageTypes)
  .withTransport(
    new SqsTransport({
      awsRegion: process.env.AWS_REGION,
      awsAccountId: process.env.AWS_ACCOUNT_ID,
      queueName: process.env.QUEUE_NAME,
      deadLetterQueueName: `${process.env.QUEUE_NAME}-dead-letter`
    })
  )
  .withHandler(
    handlerFor(TestCommand, command => {
      process.stdout.write(`handled ${command.id}\n`)
    })
  )
  .withReceiver(new BusSqsLambdaReceiver({ reportBatchItemFailures: true }))
  .withInterruptSignals([])
  .build()

// Awaited in the handler, since a CommonJS bundle can't have a top-level await
const initialized = bus.initialize()

export const handler = async (
  event: SQSEvent
): Promise<SQSBatchResponse | void> => {
  await initialized
  return bus.receive(event)
}
