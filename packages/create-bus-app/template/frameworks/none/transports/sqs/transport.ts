import type { Transport } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import { env } from './env.js'

/**
 * Sends and receives messages with Amazon SQS and SNS. The AWS SDK reads its credentials and AWS_ENDPOINT_URL from the
 * environment. On AWS, set neither: that variable is for LocalStack, and the service's role gives it credentials.
 * @see https://node-ts.github.io/bus/transports/amazon-sqs
 */
export const createTransport = (): Transport =>
  new SqsTransport({
    awsRegion: env('AWS_REGION'),
    awsAccountId: env('AWS_ACCOUNT_ID'),
    queueName: 'my-service',
    // Where messages go once they've failed too often
    deadLetterQueueName: 'my-service-dead-letter'
  })
