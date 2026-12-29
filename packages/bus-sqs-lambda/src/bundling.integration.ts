import { SNSClient } from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  ReceiveMessageCommand,
  SQSClient,
  Message as SqsMessage
} from '@aws-sdk/client-sqs'
import { Bus, BusInstance, handlerFor, Logger } from '@node-ts/bus-core'
import { SqsTransport } from '@node-ts/bus-sqs'
import type { SQSEvent } from 'aws-lambda'
import { build, BuildOptions } from 'esbuild'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Mock } from 'typemoq'
import {
  messageTypes,
  TestCommand,
  TestCommandOutcome,
  toLambdaRecord
} from './test'

jest.setTimeout(60000)

// Overridable so CI and contributors can point at LocalStack on a different host/port
const LOCALSTACK_ENDPOINT =
  process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const AWS_REGION = process.env.AWS_REGION!
const AWS_ACCOUNT_ID = process.env.AWS_ACCOUNT_ID!

/**
 * Calls the function with an event, as Lambda does, and writes what it returns after what its handlers write
 */
const INVOKE = `
  const [file, event] = process.argv.slice(1)
  const { handler } = await import(file)
  console.log(JSON.stringify(await handler(JSON.parse(event))))
`

// The options in docs/guide/bundling.md
const FORMATS: [name: string, file: string, options: BuildOptions][] = [
  [
    'an ES module',
    'index.mjs',
    {
      format: 'esm',
      banner: {
        js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);"
      }
    }
  ],
  ['CommonJS', 'index.cjs', { format: 'cjs' }]
]

describe('BusSqsLambdaReceiver', () => {
  const sqs = new SQSClient({
    endpoint: LOCALSTACK_ENDPOINT,
    region: AWS_REGION
  })
  const sns = new SNSClient({
    endpoint: LOCALSTACK_ENDPOINT,
    region: AWS_REGION
  })
  const queueName = `bus-sqs-lambda-bundling-${randomUUID()}`
  const transport = new SqsTransport(
    {
      awsRegion: AWS_REGION,
      awsAccountId: AWS_ACCOUNT_ID,
      queueName,
      deadLetterQueueName: `${queueName}-dead-letter`
    },
    sqs,
    sns
  )
  let bus: BusInstance
  let bundleDirectory: string

  beforeAll(async () => {
    bundleDirectory = await mkdtemp(join(tmpdir(), 'bus-sqs-lambda-'))
    // Provisions the queue that the function checks, and sends to it. The function handles what it's sent.
    bus = Bus.configure()
      .withLogger(() => Mock.ofType<Logger>().object)
      .withMessageTypes(messageTypes)
      .withTransport(transport)
      .withHandler(handlerFor(TestCommand, () => undefined))
      .withAutoProvision()
      .build()
    await bus.initialize()
  })

  afterAll(async () => {
    await bus.dispose()
    await Promise.all(
      [transport.queueUrl, transport.deadLetterQueueUrl].map(async QueueUrl =>
        sqs.send(new DeleteQueueCommand({ QueueUrl }))
      )
    )
    sqs.destroy()
    sns.destroy()
    await rm(bundleDirectory, { recursive: true })
  })

  describe.each(FORMATS)(
    'when esbuild bundles the function as %s',
    (_name, file, options) => {
      const command = new TestCommand(randomUUID(), TestCommandOutcome.Succeed)
      let output: string[]

      beforeAll(async () => {
        const outfile = join(bundleDirectory, file)
        await build({
          ...options,
          entryPoints: [join(__dirname, 'test', 'bundled-function.ts')],
          bundle: true,
          platform: 'node',
          minify: true,
          outfile
        })

        await bus.send(command)
        const messages: SqsMessage[] = []
        while (!messages.length) {
          const { Messages = [] } = await sqs.send(
            new ReceiveMessageCommand({
              QueueUrl: transport.queueUrl,
              WaitTimeSeconds: 1,
              VisibilityTimeout: 600,
              MessageSystemAttributeNames: ['All'],
              MessageAttributeNames: ['All']
            })
          )
          messages.push(...Messages)
        }
        const event: SQSEvent = {
          Records: messages.map(message => toLambdaRecord(message))
        }

        const { stdout } = await promisify(execFile)(
          process.execPath,
          [
            '--input-type=module',
            '--eval',
            INVOKE,
            outfile,
            JSON.stringify(event)
          ],
          {
            cwd: bundleDirectory,
            env: {
              ...process.env,
              AWS_ENDPOINT_URL: LOCALSTACK_ENDPOINT,
              QUEUE_NAME: queueName
            }
          }
        )
        output = stdout.trim().split('\n')
      })

      it('should handle the message and report no failures', () => {
        expect(output).toEqual([
          `handled ${command.id}`,
          JSON.stringify({ batchItemFailures: [] })
        ])
      })
    }
  )
})
