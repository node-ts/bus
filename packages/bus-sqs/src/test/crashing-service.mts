import { SNSClient } from '@aws-sdk/client-sns'
import { SQSClient } from '@aws-sdk/client-sqs'
import { SqsTransport } from '@node-ts/bus-sqs'
import { runCrashingService } from '@node-ts/bus-test'

const {
  QUEUE_NAME,
  DEAD_LETTER_QUEUE_NAME,
  ENDPOINT,
  AWS_REGION,
  AWS_ACCOUNT_ID
} = process.env
const client = { endpoint: ENDPOINT, region: AWS_REGION }

await runCrashingService(
  new SqsTransport(
    {
      awsRegion: AWS_REGION,
      awsAccountId: AWS_ACCOUNT_ID,
      queueName: QUEUE_NAME!,
      deadLetterQueueName: DEAD_LETTER_QUEUE_NAME
    },
    new SQSClient(client),
    new SNSClient(client)
  ),
  1
)
