import { SNSClient } from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SQSClient,
  Message as SQSMessage
} from '@aws-sdk/client-sqs'
import { Bus, BusInstance, FAILURE_HEADER, handlerFor } from '@node-ts/bus-core'
import {
  CRASHING_VALUE,
  CrashTestCommand,
  runUntilKilled,
  silentLogger
} from '@node-ts/bus-test'
import { randomUUID } from 'node:crypto'
import { EventEmitter, once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SQSMessageBody, SqsTransport } from './sqs-transport'

const MAX_RECEIVE_COUNT = 3
const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const { AWS_REGION, AWS_ACCOUNT_ID } = process.env

jest.setTimeout(90_000)

describe('SqsTransport', () => {
  const sqs = new SQSClient({ endpoint, region: AWS_REGION })
  const sns = new SNSClient({ endpoint, region: AWS_REGION })
  const queueName = `bus-sqs-crash-${randomUUID()}`
  const deadLetterQueueName = `${queueName}-dead-letter`

  describe('when a message kills every process that handles it', () => {
    const sut = new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName,
        deadLetterQueueName,
        // As in the script
        resolveTopicName: () => queueName,
        visibilityTimeout: 2,
        waitTimeSeconds: 1,
        maxReceiveCount: MAX_RECEIVE_COUNT
      },
      sqs,
      sns
    )
    const handled: string[] = []
    const exits: unknown[] = []
    let bus: BusInstance
    let deadLetter: SQSMessage

    beforeAll(async () => {
      bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(sut)
        .withHandler(
          handlerFor(CrashTestCommand, ({ value }) => {
            handled.push(value)
          })
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await bus.send(CrashTestCommand({ value: CRASHING_VALUE }))
      for (let run = 0; run < MAX_RECEIVE_COUNT; run++) {
        exits.push(
          await runUntilKilled(join(__dirname, 'test/crashing-service.mts'), {
            QUEUE_NAME: queueName,
            ENDPOINT: endpoint
          })
        )
      }
      expect(exits).toEqual(Array(MAX_RECEIVE_COUNT).fill('SIGKILL'))

      await bus.start()
      while (!deadLetter) {
        const { Messages: messages = [] } = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: sut.deadLetterQueueUrl,
            MessageAttributeNames: ['All'],
            WaitTimeSeconds: 1
          })
        )
        deadLetter = messages[0]
      }
    })

    afterAll(async () => {
      await bus.dispose()
      for (const QueueUrl of [sut.queueUrl, sut.deadLetterQueueUrl]) {
        await sqs.send(new DeleteQueueCommand({ QueueUrl }))
      }
    })

    it('should be moved to the dead letter queue by SQS, without being handled again', () => {
      const { Message: body } = JSON.parse(deadLetter.Body!) as SQSMessageBody
      expect(JSON.parse(body)).toMatchObject({ value: CRASHING_VALUE })
      expect(handled).toEqual([])
    })

    it('should have no failure, since the bus did not see it fail', () => {
      expect(deadLetter.MessageAttributes ?? {}).not.toHaveProperty(
        FAILURE_HEADER
      )
    })
  })

  describe('when a process that handles many messages at once is killed', () => {
    const NUM_MESSAGES = 100
    const CONCURRENCY = 20
    const busyQueueName = `bus-sqs-busy-${randomUUID()}`
    const sut = new SqsTransport(
      {
        awsRegion: AWS_REGION,
        awsAccountId: AWS_ACCOUNT_ID,
        queueName: busyQueueName,
        deadLetterQueueName: `${busyQueueName}-dead-letter`,
        // As in the script
        resolveTopicName: () => busyQueueName,
        visibilityTimeout: 3,
        waitTimeSeconds: 1
      },
      sqs,
      sns
    )
    const values = Array.from({ length: NUM_MESSAGES }, (_, i) => String(i))
    const handled: string[] = []
    let handledByKilled: string[]
    let bus: BusInstance

    beforeAll(async () => {
      const directory = mkdtempSync(join(tmpdir(), 'bus-sqs-'))
      const file = join(directory, 'handled')
      const events = new EventEmitter()
      bus = Bus.configure()
        .withLogger(() => silentLogger)
        .withTransport(sut)
        .withConcurrency(CONCURRENCY)
        .withHandler(
          handlerFor(CrashTestCommand, ({ value }) => {
            handled.push(value)
            events.emit('handled')
          })
        )
        .withAutoProvision()
        .build()
      await bus.initialize()
      await Promise.all(
        values.map(async value => bus.send(CrashTestCommand({ value })))
      )
      const exit = await runUntilKilled(
        join(__dirname, 'test/busy-service.mts'),
        {
          QUEUE_NAME: busyQueueName,
          CONCURRENCY: String(CONCURRENCY),
          NUM_HANDLED: String(NUM_MESSAGES / 2),
          HANDLED_FILE: file,
          ENDPOINT: endpoint
        }
      )
      expect(exit).toEqual('SIGKILL')
      handledByKilled = readFileSync(file, 'utf8').trim().split('\n')
      rmSync(directory, { recursive: true })

      await bus.start()
      while (new Set([...handledByKilled, ...handled]).size < NUM_MESSAGES) {
        await once(events, 'handled')
      }
    })

    afterAll(async () => {
      await bus.dispose()
      for (const QueueUrl of [sut.queueUrl, sut.deadLetterQueueUrl]) {
        await sqs.send(new DeleteQueueCommand({ QueueUrl }))
      }
    })

    it('should handle every message', () => {
      expect(new Set([...handledByKilled, ...handled])).toEqual(new Set(values))
    })

    it('should only repeat what the process had not deleted yet', () => {
      const repeated = handled.filter(value => handledByKilled.includes(value))
      expect(repeated.length).toBeLessThanOrEqual(CONCURRENCY)
    })
  })
})
