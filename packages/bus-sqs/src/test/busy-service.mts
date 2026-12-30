import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'
import { Bus, handlerFor, sleep } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { CrashTestCommand, silentLogger } from '@node-ts/bus-test'
import { appendFileSync } from 'node:fs'

// Handles messages, writes the value of each to a file, and is killed once it has handled some of them
const {
  QUEUE_NAME: queueName,
  CONCURRENCY,
  NUM_HANDLED,
  HANDLED_FILE,
  ENDPOINT,
  AWS_REGION,
  AWS_ACCOUNT_ID
} = process.env
const client = { endpoint: ENDPOINT, region: AWS_REGION }
let numLeft = Number(NUM_HANDLED)

const bus = Bus.configure()
  .withLogger(() => silentLogger)
  .withTransport(
    new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName,
        deadLetterQueueName: `${queueName}-dead-letter`,
        resolveTopicName: () => queueName!
      },
      new SQSClient(client),
      new SNSClient(client)
    )
  )
  .withConcurrency(Number(CONCURRENCY))
  .withHandler(
    handlerFor(CrashTestCommand, async ({ value }) => {
      await sleep(20)
      appendFileSync(HANDLED_FILE!, `${value}\n`)
      if (--numLeft === 0) {
        process.kill(process.pid, 'SIGKILL')
      }
    })
  )
  .build()
await bus.initialize()
await bus.start()
