import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'
import { SqsTransport } from '@node-ts/bus-sqs'
import { runCrashingService } from '@node-ts/bus-test'

const {
  QUEUE_NAME,
  // Added to the name, for queues of this run only
  QUEUE_SUFFIX = '',
  ENDPOINT,
  AWS_REGION,
  AWS_ACCOUNT_ID
} = process.env
const queueName = `${QUEUE_NAME!}${QUEUE_SUFFIX}`
const client = { endpoint: ENDPOINT, region: AWS_REGION }

await runCrashingService(
  new SqsTransport(
    {
      awsRegion: AWS_REGION,
      awsAccountId: AWS_ACCOUNT_ID,
      queueName,
      deadLetterQueueName: `${queueName}-dead-letter`,
      // Of its own, since suites that run at the same time send the same message
      resolveTopicName: () => queueName
    },
    new SQSClient(client),
    new SNSClient(client)
  ),
  1
)
