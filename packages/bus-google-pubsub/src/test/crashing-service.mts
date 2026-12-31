import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'
import { runCrashingService } from '@node-ts/bus-test'

const { QUEUE_NAME, CONCURRENCY, PROJECT_ID, ACK_DEADLINE_SECONDS } =
  process.env

if (!process.env.PUBSUB_EMULATOR_HOST) {
  throw new Error('Set PUBSUB_EMULATOR_HOST, or it would connect to Google')
}

await runCrashingService(
  new GooglePubSubTransport({
    queueName: QUEUE_NAME!,
    projectId: PROJECT_ID,
    ackDeadlineSeconds: Number(ACK_DEADLINE_SECONDS ?? 3)
  }),
  Number(CONCURRENCY)
)
