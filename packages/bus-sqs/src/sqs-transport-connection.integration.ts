import { SNSClient } from '@aws-sdk/client-sns'
import {
  CreateQueueCommand,
  DeleteQueueCommand,
  GetQueueUrlCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import { Bus, handlerFor, Logger } from '@node-ts/bus-core'
import {
  CrashTestCommand,
  ServerAddress,
  transportConnectionTests
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { Agent } from 'node:http'
import { setTimeout } from 'node:timers/promises'
import { Mock } from 'typemoq'
import { SqsTransport } from './sqs-transport'

const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { hostname, port } = new URL(LOCALSTACK_ENDPOINT)
const region = process.env.AWS_REGION

const queueName = 'integration-bus-sqs-connection-test'
const deadLetterQueueName = `${queueName}-dead-letter`

jest.setTimeout(60_000)

describe('SqsTransport', () => {
  afterAll(async () => {
    const sqs = new SQSClient({ endpoint: LOCALSTACK_ENDPOINT, region })
    for (const QueueName of [queueName, deadLetterQueueName]) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }))
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  describe('when the queue does not exist', () => {
    it('should not be ready until it does, and then at once', async () => {
      const name = `health-${randomUUID()}`
      const sqs = new SQSClient({ endpoint: LOCALSTACK_ENDPOINT, region })
      const sut = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new SqsTransport(
            {
              awsRegion: region,
              awsAccountId: process.env.AWS_ACCOUNT_ID,
              queueName: name,
              deadLetterQueueName: `${name}-dead-letter`
            },
            new SQSClient({
              region,
              endpoint: LOCALSTACK_ENDPOINT,
              useQueueUrlAsEndpoint: false
            }),
            new SNSClient({ region, endpoint: LOCALSTACK_ENDPOINT })
          )
        )
        .withResourceVerification(false)
        .withHandler(handlerFor(CrashTestCommand, () => undefined))
        .build()
      await sut.initialize()
      await sut.start()
      while (!sut.health().transport.code) {
        await setTimeout(50)
      }
      const health = sut.health()
      expect(health).toMatchObject({
        live: true,
        ready: false,
        transport: { status: 'down', code: 'QueueDoesNotExist' }
      })
      const shown = JSON.stringify(health)
      expect(
        [name, hostname, process.env.AWS_ACCOUNT_ID!].filter(text =>
          shown.includes(text)
        )
      ).toEqual([])

      await sqs.send(new CreateQueueCommand({ QueueName: name }))
      const createdAt = Date.now()
      while (!sut.health().ready) {
        await setTimeout(50)
      }
      // Rather than after a poll that waits 10 seconds for a message
      expect(Date.now() - createdAt).toBeLessThan(5_000)
      await sut.dispose()
      const { QueueUrl } = await sqs.send(
        new GetQueueUrlCommand({ QueueName: name })
      )
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    })
  })

  const createTransport = (server: ServerAddress) => {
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

  describe('when it has not connected', () => {
    // The shared tests leave out a transport that has no connectionHealth()
    it('should not know its health', () => {
      expect(
        createTransport({ host: hostname, port: 1 }).connectionHealth()
      ).toEqual({
        status: 'unknown'
      })
    })
  })

  transportConnectionTests(
    { host: hostname, port: Number(port || 4566) },
    createTransport,
    { noticesFrozenBroker: true }
  )
})
