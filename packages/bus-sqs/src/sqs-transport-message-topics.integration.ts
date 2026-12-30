import {
  AuthorizationErrorException,
  GetTopicAttributesCommand,
  PublishCommand,
  SNSClient
} from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  GetQueueUrlCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  Logger,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { messageTopicTests, TestCommand } from '@node-ts/bus-test'
import { Mock } from 'typemoq'
import { SqsTransport } from './sqs-transport'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const region = process.env.AWS_REGION

const queueName = 'integration-bus-sqs-message-topics'
const deadLetterQueueName = `${queueName}-dead-letter`

const createTransport = (
  sns: SNSClient = new SNSClient({ endpoint, region })
): SqsTransport =>
  new SqsTransport(
    {
      awsRegion: region,
      awsAccountId: process.env.AWS_ACCOUNT_ID,
      queueName,
      deadLetterQueueName,
      waitTimeSeconds: 1
    },
    new SQSClient({ endpoint, region }),
    sns
  )

describe('SqsTransport', () => {
  afterAll(async () => {
    const sqs = new SQSClient({ endpoint, region })
    for (const QueueName of [queueName, deadLetterQueueName]) {
      const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName }))
      await sqs.send(new DeleteQueueCommand({ QueueUrl }))
    }
  })

  messageTopicTests(() => createTransport())

  // LocalStack doesn't enforce IAM policies unless it's paid for, so SNS' refusal is made up
  describe('when SNS does not allow the service to publish to a topic', () => {
    const refusal = new AuthorizationErrorException({
      message: 'User is not authorized to perform: SNS:Publish',
      $metadata: {}
    })
    let bus: BusInstance
    let transport: SqsTransport
    let error: ResourcesNotProvisioned

    beforeAll(async () => {
      const sns = new SNSClient({ endpoint, region })
      sns.middlewareStack.add(
        (next, { commandName }) =>
          async args => {
            if (
              [PublishCommand.name, GetTopicAttributesCommand.name].includes(
                commandName!
              )
            ) {
              throw refusal
            }
            return next(args)
          },
        { step: 'initialize' }
      )
      transport = createTransport(sns)
      bus = Bus.configure()
        .withTransport(transport)
        .withLogger(() => Mock.ofType<Logger>().object)
        .asSendOnly()
        .build()
      await bus.initialize()
      error = (await bus
        .send(new TestCommand('value', new Date()))
        .catch((e: unknown) => e)) as ResourcesNotProvisioned
    })

    afterAll(async () => bus.dispose())

    it('should reject with ResourcesNotProvisioned, saying that may be why', () => {
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect(error.messageName).toEqual(TestCommand.NAME)
      expect(error.message).toContain("isn't allowed to publish to it")
      expect(error.help).toContain('--permissions')
    })

    it('should have the error of SNS as its cause', () => {
      expect(error.cause).toBe(refusal)
    })

    it('should count the topic as missing when the bus checks it', async () => {
      expect(
        await transport.findMissingMessageTopics([TestCommand.NAME])
      ).toEqual([
        expect.stringContaining("isn't allowed to check it with sns:GetTop")
      ])
    })
  })

  describe('when a bus that checks the messages it sends plans its permissions', () => {
    it.each([
      [true, ['sns:Publish', 'sns:GetTopicAttributes']],
      [false, ['sns:Publish']]
    ])(
      'should only include checking the topics if it does (%s)',
      async (sentMessages, actions) => {
        const bus = Bus.configure()
          .withTransport(createTransport())
          .withLogger(() => Mock.ofType<Logger>().object)
          .withSentMessages(TestCommand)
          .withResourceVerification({ sentMessages })
          .asSendOnly()
          .build()
        const [{ runtimePermissions }] = await bus.provision({ dryRun: true })
        await bus.dispose()
        const { Statement } = runtimePermissions!.document as {
          Statement: { Action: string[] }[]
        }
        expect(Statement.flatMap(({ Action }) => Action)).toEqual(actions)
      }
    )
  })
})
