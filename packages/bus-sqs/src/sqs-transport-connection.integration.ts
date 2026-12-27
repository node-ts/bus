import { SNSClient } from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  GetQueueUrlCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import { transportConnectionTests } from '@node-ts/bus-test'
import { Agent } from 'node:http'
import { SqsTransport } from './sqs-transport'

const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { hostname, port } = new URL(LOCALSTACK_ENDPOINT)
const region = process.env.AWS_REGION

const queueName = 'integration-bus-sqs-connection-test'
const deadLetterQueueName = `${queueName}-dead-letter`

describe('SqsTransport', () => {
  afterAll(async () => {
    const sqs = new SQSClient({ endpoint: LOCALSTACK_ENDPOINT, region })
    for (const QueueName of [queueName, deadLetterQueueName]) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }))
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  transportConnectionTests(
    { host: hostname, port: Number(port || 4566) },
    server => {
      const client = {
        region,
        endpoint: `http://${server.host}:${server.port}`,
        useQueueUrlAsEndpoint: false,
        // The idle connections that a client keeps don't keep a process running, so only those of requests count
        requestHandler: { httpAgent: new Agent({ keepAlive: false }) }
      }
      return new SqsTransport(
        {
          awsRegion: region,
          awsAccountId: process.env.AWS_ACCOUNT_ID,
          queueName,
          deadLetterQueueName,
          visibilityTimeout: 3,
          waitTimeSeconds: 1
        },
        new SQSClient(client),
        new SNSClient(client)
      )
    }
  )
})
