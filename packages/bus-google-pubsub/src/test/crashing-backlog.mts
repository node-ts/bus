import { Bus, handlerFor } from '@node-ts/bus-core'
import { GooglePubSubTransport } from '@node-ts/bus-google-pubsub'
import {
  ABANDONED_MESSAGE_LIMIT,
  CRASHING_VALUE,
  CrashTestCommand,
  silentLogger
} from '@node-ts/bus-test'

/**
 * Handles messages quickly, so that many are read ahead, until one kills it
 */
const { QUEUE_NAME, PROJECT_ID, ACK_DEADLINE_SECONDS } = process.env

if (!process.env.PUBSUB_EMULATOR_HOST) {
  throw new Error('Set PUBSUB_EMULATOR_HOST, or it would connect to Google')
}

const bus = Bus.configure()
  .withLogger(() => silentLogger)
  .withTransport(
    new GooglePubSubTransport({
      queueName: QUEUE_NAME!,
      deadLetterQueueName: QUEUE_NAME!,
      projectId: PROJECT_ID,
      ackDeadlineSeconds: Number(ACK_DEADLINE_SECONDS)
    })
  )
  .withAbandonedMessageLimit(ABANDONED_MESSAGE_LIMIT)
  .withHandler(
    handlerFor(CrashTestCommand, async ({ value }) => {
      if (value === CRASHING_VALUE) {
        process.kill(process.pid, 'SIGKILL')
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    })
  )
  .build()
await bus.initialize()
await bus.start()
