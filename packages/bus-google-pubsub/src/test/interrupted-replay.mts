import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'
import { runInterruptedReplay } from '@node-ts/bus-test'

const { QUEUE_NAME, PROJECT_ID } = process.env

if (!process.env.PUBSUB_EMULATOR_HOST) {
  throw new Error('Set PUBSUB_EMULATOR_HOST, or it would connect to Google')
}

await runInterruptedReplay(
  new GooglePubSubTransport({
    queueName: QUEUE_NAME!,
    deadLetterQueueName: QUEUE_NAME,
    projectId: PROJECT_ID
  })
)
