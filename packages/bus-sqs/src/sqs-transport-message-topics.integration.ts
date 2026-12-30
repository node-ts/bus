import {
  AuthorizationErrorException,
  NotFoundException,
  SNSClient,
  SNSServiceException
} from '@aws-sdk/client-sns'
import {
  DeleteQueueCommand,
  GetQueueUrlCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import { Bus, BusInstance, Logger } from '@node-ts/bus-core'
import { defineCommand } from '@node-ts/bus-messages'
import { messageTopicTests, TestCommand } from '@node-ts/bus-test'
import { Mock } from 'typemoq'
import { SqsTopicCheckRefused } from './error'
import { SqsTransport } from './sqs-transport'

const endpoint = process.env.LOCALSTACK_ENDPOINT || 'http://localhost:4566'
const region = process.env.AWS_REGION

const queueName = 'integration-bus-sqs-message-topics'
const deadLetterQueueName = `${queueName}-dead-letter`

/**
 * Never provisioned, so it has no topic
 */
const TestUnprovisionedCommand = defineCommand(
  '@node-ts/bus-sqs/test-unprovisioned-command'
)()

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

  /**
   * Makes a bus that only sends, whose SNS client rejects with an error, or uses LocalStack without one
   */
  const createSender = (error?: Error, sentMessages = false): BusInstance => {
    const sns = new SNSClient({ endpoint, region })
    if (error) {
      sns.middlewareStack.add(
        () => async () => {
          throw error
        },
        { step: 'initialize' }
      )
    }
    return Bus.configure()
      .withTransport(createTransport(sns))
      .withLogger(() => Mock.ofType<Logger>().object)
      .withSentMessages(TestUnprovisionedCommand)
      .withResourceVerification({ sentMessages })
      .withInterruptSignals([])
      .asSendOnly()
      .build()
  }

  /**
   * Sends the message with a bus of its own
   * @returns what it's rejected with
   */
  const sendWith = async (error?: Error): Promise<unknown> => {
    const bus = createSender(error)
    await bus.initialize()
    const rejection: unknown = await bus
      .send(TestUnprovisionedCommand())
      .catch((e: unknown) => e)
    await bus.dispose()
    return rejection
  }

  const initializeWith = async (error: Error): Promise<unknown> => {
    const bus = createSender(error, true)
    const rejection: unknown = await bus.initialize().catch((e: unknown) => e)
    await bus.dispose()
    return rejection
  }

  describe('when a message is sent to a topic that does not exist', () => {
    let error: NotFoundException

    beforeAll(async () => {
      error = (await sendWith()) as NotFoundException
    })

    it('should reject with the error of SNS, as it always has', () => {
      expect(error).toBeInstanceOf(NotFoundException)
      expect(error).toBeInstanceOf(SNSServiceException)
      expect(error.name).toEqual('NotFoundException')
      expect(error.$metadata.httpStatusCode).toEqual(404)
      expect(error.$fault).toEqual('client')
    })

    it('should add the topic, the message and the fix to its text', () => {
      expect(error.message).toMatch(
        /^Topic does not exist\. SqsTransport can't send .*test-unprovisioned-command, because its SNS topic arn:aws:sns:.* doesn't exist\. .*withSentMessages\(\).*bus provision/
      )
    })

    it('should have the same text in its stack, which is logged', () => {
      expect(error.stack).toContain(`NotFoundException: ${error.message}\n`)
      expect(error.stack).toMatch(/\n\s+at /)
    })
  })

  // LocalStack doesn't enforce IAM policies unless it's paid for, so SNS' refusal is made up
  describe('when SNS does not allow the service to use a topic', () => {
    const createRefusal = () =>
      new AuthorizationErrorException({
        message: 'User is not authorized to perform: SNS:Publish',
        $metadata: { httpStatusCode: 403 }
      })

    it('should reject a send with the error of SNS, without saying that the topic is missing', async () => {
      const refusal = createRefusal()
      const error = (await sendWith(refusal)) as AuthorizationErrorException
      expect(error).toBe(refusal)
      expect(error).toBeInstanceOf(AuthorizationErrorException)
      expect(error.name).toEqual('AuthorizationErrorException')
      expect(error.$metadata.httpStatusCode).toEqual(403)
      expect(error.message).toMatch(
        /^User is not authorized to perform: SNS:Publish\. SqsTransport can't send .*SNS doesn't allow the service to publish to arn:.*isn't provisioned.*withSentMessages\(\).*--permissions/
      )
      expect(error.message).not.toContain("doesn't exist")
    })

    it('should only explain an error once, when a client rejects with the same one again', async () => {
      const refusal = createRefusal()
      await sendWith(refusal)
      const { message } = refusal
      await sendWith(refusal)
      expect(refusal.message).toEqual(message)
    })

    it('should not start a bus that checks it, without saying that the topic is missing', async () => {
      const refusal = createRefusal()
      const error = (await initializeWith(refusal)) as SqsTopicCheckRefused
      expect(error).toBeInstanceOf(SqsTopicCheckRefused)
      expect(error.topicArns).toEqual([
        expect.stringContaining('test-unprovisioned-command')
      ])
      expect(error.missingTopicArns).toEqual([])
      expect(error.message).not.toContain("doesn't exist")
      expect(error.help).toContain('sns:GetTopicAttributes')
      expect(error.cause).toBe(refusal)
    })
  })

  describe("when the service's role cannot be assumed", () => {
    // What STS says, before SNS is asked anything
    const createRefusal = () =>
      Object.assign(new Error('Not authorized to assume the role'), {
        name: 'AccessDenied'
      })

    it('should leave the error of a send as it is', async () => {
      const refusal = createRefusal()
      expect(await sendWith(refusal)).toBe(refusal)
      expect(refusal.message).toEqual('Not authorized to assume the role')
    })

    it('should not start a bus that checks its topics, with the same error', async () => {
      const refusal = createRefusal()
      expect(await initializeWith(refusal)).toBe(refusal)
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
