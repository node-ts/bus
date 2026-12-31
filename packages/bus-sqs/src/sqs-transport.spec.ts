import {
  CreateTopicCommand,
  GetSubscriptionAttributesCommand,
  ListSubscriptionsByTopicCommand,
  ListSubscriptionsByTopicCommandInput,
  ListSubscriptionsByTopicResponse,
  ListSubscriptionsCommand,
  PublishCommand,
  SNSClient,
  SubscribeCommand,
  UnsubscribeCommand
} from '@aws-sdk/client-sns'
import {
  ChangeMessageVisibilityCommand,
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  GetQueueUrlCommand,
  Message,
  QueueDoesNotExist,
  ReceiveMessageCommand,
  SendMessageCommand,
  SetQueueAttributesCommand,
  SQSClient
} from '@aws-sdk/client-sqs'
import {
  Bus,
  BusInstance,
  createMessageFailure,
  DebugLogger,
  DefaultHandlerRegistry,
  DefaultMessageSerializer,
  EndpointNotFound,
  FAILURE_HEADER,
  fromFailureHeader,
  handlerFor,
  JsonSerializer,
  Logger,
  MessageFailure,
  MessageSerializer,
  ProvisioningPlan,
  PruneResourcesMissing,
  PruningPlan,
  ResourcesNotProvisioned,
  ReturnAddressInvalid,
  serializeError,
  TransportHeaderReserved,
  TransportInitializationOptions,
  TransportMessage,
  TransportOutgoingMessage,
  TransportProvisionOptions,
  TransportPruneOptions
} from '@node-ts/bus-core'
import {
  Message as BusMessage,
  defineCommand,
  defineEvent,
  Event,
  MessageAttributes
} from '@node-ts/bus-messages'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, Server } from 'node:http'
import { AddressInfo, Socket } from 'node:net'
import { IMock, It, Mock, Times } from 'typemoq'
import { SqsMessageNoLongerHeld, SqsTransportDisposed } from './error'
import {
  fromMessageAttributeMap,
  SnsMessageAttributeMap,
  SqsMessageAttributes,
  SqsTransport,
  toFailedAttempts,
  toHeaderAttributeMap,
  toMessageAttributeMap
} from './sqs-transport'
import { SqsTransportConfiguration } from './sqs-transport-configuration'
import { isolateAwsEnvironment, onFirstSend } from './test'

/**
 * Writes and reads messages as plain JSON
 */
const messageSerializer: MessageSerializer = {
  serialize: message => JSON.stringify(message),
  deserialize: body => JSON.parse(body)
}

/**
 * What a bus with a handler for `test-message` passes the transport
 */
const handledMessages = {
  handledMessageNames: ['test-message'],
  topicIdentifiers: []
}

class TestUnprovisionedEvent extends Event {
  static NAME = 'test-unprovisioned-event'
  $name = TestUnprovisionedEvent.NAME
  $version = 0
}

/**
 * A message to check, before a test sets its headers
 */
const outgoing: TransportOutgoingMessage = {
  message: { $name: '@node-ts/bus-sqs/test-message', $version: 0 },
  attributes: { attributes: {}, stickyAttributes: {} },
  headers: {}
}

/**
 * Counts the requests to a mocked client, and how many it has at once
 */
const countRequestsInFlight = () => {
  let inFlight = 0
  const requests = {
    total: 0,
    mostInFlight: 0,
    /**
     * Answers a request once every other that can start has started
     */
    answer: async () => {
      requests.total++
      inFlight++
      requests.mostInFlight = Math.max(requests.mostInFlight, inFlight)
      await new Promise(resolve => setImmediate(resolve))
      inFlight--
    }
  }
  return requests
}

const DEAD_LETTER_QUEUE_ARN = 'arn:aws:sqs:us-west-2:12345678:dead-letter'
const DEAD_LETTER_QUEUE_URL =
  'https://sqs.us-west-2.amazonaws.com/12345678/dead-letter'

/**
 * Has a transport resolve its queues without asking SQS about them
 */
const withoutVerifying: TransportInitializationOptions = {
  sendOnly: false,
  handledMessageNames: [],
  topicIdentifiers: [],
  isHandled: () => false,
  verifyResources: false,
  autoProvision: false
}

describe('sqs-transport', () => {
  describe('when converting SNS attribute values to message attributes', () => {
    const correlationId = randomUUID()

    const sqsAttributes: SqsMessageAttributes = {
      'stickyAttributes.attribute1': { Type: 'String', Value: 'b' },
      'stickyAttributes.attribute2': { Type: 'Number', Value: '2' },
      correlationId: { Type: 'String', Value: correlationId },
      'attributes.attribute2': { Type: 'Number', Value: '1' },
      'attributes.attribute1': { Type: 'String', Value: 'a' }
    }

    let messageAttributes: MessageAttributes

    beforeEach(() => {
      messageAttributes = fromMessageAttributeMap(sqsAttributes)
    })

    it('should parse the correlation id', () => {
      expect(messageAttributes.correlationId).toEqual(correlationId)
    })

    it('should leave out the messageId and sentAt when they are missing', () => {
      expect(messageAttributes).not.toHaveProperty('messageId')
      expect(messageAttributes).not.toHaveProperty('sentAt')
    })

    it('should parse the attributes', () => {
      expect(messageAttributes.attributes).toMatchObject({
        attribute1: 'a',
        attribute2: 1
      })
    })

    it('should parse the sticky attributes', () => {
      expect(messageAttributes.stickyAttributes).toMatchObject({
        attribute1: 'b',
        attribute2: 2
      })
    })
  })

  describe('when converting boolean and falsy message attributes to SNS attribute values', () => {
    const messageOptions: MessageAttributes = {
      attributes: { flag: true, off: false, zero: 0, empty: '', name: 'x' },
      stickyAttributes: { flag: true, off: false, zero: 0, empty: '' }
    }

    let messageAttributes: SnsMessageAttributeMap

    beforeEach(() => {
      messageAttributes = toMessageAttributeMap(messageOptions)
    })

    it('should encode booleans as a String with a boolean type suffix', () => {
      expect(messageAttributes['attributes.flag']).toEqual({
        DataType: 'String.boolean',
        StringValue: 'true'
      })
      expect(messageAttributes['stickyAttributes.flag']).toEqual({
        DataType: 'String.boolean',
        StringValue: 'true'
      })
    })

    it('should keep false and 0 values', () => {
      expect(messageAttributes['attributes.off']).toEqual({
        DataType: 'String.boolean',
        StringValue: 'false'
      })
      expect(messageAttributes['attributes.zero']).toEqual({
        DataType: 'Number',
        StringValue: '0'
      })
      expect(messageAttributes['stickyAttributes.off']).toEqual({
        DataType: 'String.boolean',
        StringValue: 'false'
      })
      expect(messageAttributes['stickyAttributes.zero']).toEqual({
        DataType: 'Number',
        StringValue: '0'
      })
    })

    it('should omit empty strings, which SNS rejects', () => {
      expect(messageAttributes['attributes.empty']).toBeUndefined()
      expect(messageAttributes['stickyAttributes.empty']).toBeUndefined()
    })
  })

  describe('when round tripping message attributes through the SNS envelope', () => {
    const messageOptions: MessageAttributes = {
      correlationId: randomUUID(),
      messageId: randomUUID(),
      sentAt: new Date().toISOString(),
      replyTo: 'orders-service',
      attributes: { flag: true, off: false, zero: 0, name: 'x' },
      stickyAttributes: { flag: true, off: false, zero: 0, name: 'y' }
    }

    let messageAttributes: MessageAttributes

    beforeEach(() => {
      // SNS delivers attributes to SQS in the envelope as { Type, Value }
      const envelopeAttributes: SqsMessageAttributes = {}
      Object.entries(toMessageAttributeMap(messageOptions)).forEach(
        ([key, value]) => {
          envelopeAttributes[key] = {
            Type: value.DataType!,
            Value: value.StringValue!
          }
        }
      )
      messageAttributes = fromMessageAttributeMap(envelopeAttributes)
    })

    it('should decode the original values and types', () => {
      expect(messageAttributes).toEqual(messageOptions)
    })
  })

  describe('when converting message attributes to SNS attribute values', () => {
    const messageOptions: MessageAttributes = {
      correlationId: randomUUID(),
      messageId: randomUUID(),
      sentAt: new Date().toISOString(),
      attributes: {
        attribute1: 'a',
        attribute2: 1
      },
      stickyAttributes: {
        attribute1: 'b',
        attribute2: 2
      }
    }

    let messageAttributes: SnsMessageAttributeMap

    beforeEach(() => {
      messageAttributes = toMessageAttributeMap(messageOptions)
    })

    it('should convert the correlationId', () => {
      expect(messageAttributes.correlationId).toBeDefined()
      expect(messageAttributes.correlationId.DataType).toEqual('String')
      expect(messageAttributes.correlationId.StringValue).toEqual(
        messageOptions.correlationId
      )
    })

    it('should convert the messageId and sentAt to top level String attributes', () => {
      expect(messageAttributes.messageId).toEqual({
        DataType: 'String',
        StringValue: messageOptions.messageId
      })
      expect(messageAttributes.sentAt).toEqual({
        DataType: 'String',
        StringValue: messageOptions.sentAt
      })
    })

    it('should convert attributesValues', () => {
      expect(messageAttributes['attributes.attribute1']).toBeDefined()
      const attribute1 = messageAttributes['attributes.attribute1']
      expect(attribute1.DataType).toEqual('String')
      expect(attribute1.StringValue).toEqual('a')

      expect(messageAttributes['attributes.attribute2']).toBeDefined()
      const attribute2 = messageAttributes['attributes.attribute2']
      expect(attribute2.DataType).toEqual('Number')
      expect(attribute2.StringValue).toEqual('1')
    })

    it('should convert stickyAttributeValues', () => {
      expect(messageAttributes['stickyAttributes.attribute1']).toBeDefined()
      const attribute1 = messageAttributes['stickyAttributes.attribute1']
      expect(attribute1.DataType).toEqual('String')
      expect(attribute1.StringValue).toEqual('b')

      expect(messageAttributes['stickyAttributes.attribute2']).toBeDefined()
      const attribute2 = messageAttributes['stickyAttributes.attribute2']
      expect(attribute2.DataType).toEqual('Number')
      expect(attribute2.StringValue).toEqual('2')
    })
  })

  describe('when converting headers to SNS attribute values', () => {
    let headerAttributes: SnsMessageAttributeMap

    beforeEach(() => {
      headerAttributes = toHeaderAttributeMap({
        'x-tenant': 'acme',
        priority: 3,
        urgent: false,
        empty: ''
      })
    })

    it('should write each header under its own name with its type', () => {
      expect(headerAttributes).toEqual({
        'x-tenant': { DataType: 'String', StringValue: 'acme' },
        priority: { DataType: 'Number', StringValue: '3' },
        urgent: { DataType: 'String.boolean', StringValue: 'false' }
      })
    })
  })

  describe.each([
    'correlationId',
    'messageId',
    'sentAt',
    'replyTo',
    'attributes.tenant',
    'stickyAttributes.tenant'
  ])('when converting a header named %s', headerName => {
    let error: unknown

    beforeEach(() => {
      try {
        toHeaderAttributeMap({ [headerName]: 'value' })
      } catch (e) {
        error = e
      }
    })

    it('should throw TransportHeaderReserved', () => {
      expect(error).toBeInstanceOf(TransportHeaderReserved)
      expect(error).toMatchObject({ headerName, transportName: 'SqsTransport' })
    })
  })

  describe.each([
    'correlationId',
    'messageId',
    'sentAt',
    'replyTo',
    'attributes.tenant'
  ])('when checking send options with a header named %s', headerName => {
    let error: unknown

    beforeEach(() => {
      const sut = new SqsTransport({
        queueArn: 'arn:aws:sqs:us-west-2:12345678:test'
      } as SqsTransportConfiguration)
      try {
        sut.assertSendable({ ...outgoing, headers: { [headerName]: 'value' } })
      } catch (e) {
        error = e
      }
    })

    it('should throw TransportHeaderReserved before the bus buffers or sends the message', () => {
      expect(error).toBeInstanceOf(TransportHeaderReserved)
    })
  })

  describe('when reading a message that cannot be read', () => {
    /**
     * Reads a message from a mocked queue, returning what was read, any error, and the commands that were sent
     */
    const readMessage = async (
      message: Message,
      sendToDeadLetterQueue: (
        input: SendMessageCommand['input']
      ) => Promise<unknown> = async () => undefined,
      deadLetterQueueArn = DEAD_LETTER_QUEUE_ARN
    ) => {
      const sqs = Mock.ofType<SQSClient>()
      const sut = new SqsTransport(
        {
          queueArn: 'arn:aws:sqs:us-west-2:12345678:test',
          deadLetterQueueArn
        } as SqsTransportConfiguration,
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      await sut.initialize(withoutVerifying)

      let requestedAttributes: string[] | undefined
      const deadLettered: SendMessageCommand['input'][] = []
      const deletedReceiptHandles: (string | undefined)[] = []
      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: unknown): Promise<any> => {
          if (command instanceof ReceiveMessageCommand) {
            requestedAttributes = command.input.MessageSystemAttributeNames
            return { Messages: [message] }
          }
          if (command instanceof SendMessageCommand) {
            deadLettered.push(command.input)
            return sendToDeadLetterQueue(command.input)
          }
          if (command instanceof DeleteMessageCommand) {
            deletedReceiptHandles.push(command.input.ReceiptHandle)
          }
          return {}
        })

      const [read] = await Promise.allSettled([sut.readNextMessage()])
      return { read, deadLettered, deletedReceiptHandles, requestedAttributes }
    }
    const failureOf = ({ MessageAttributes }: SendMessageCommand['input']) =>
      fromFailureHeader(MessageAttributes?.[FAILURE_HEADER]?.StringValue)

    const namedError = (name: string) =>
      Object.assign(new Error('Rejected'), { name })

    const toMessage = (
      body: string,
      messageAttributes?: Message['MessageAttributes']
    ): Message => ({
      MessageId: randomUUID(),
      ReceiptHandle: 'receipt-handle',
      Body: body,
      Attributes: { ApproximateReceiveCount: '1' },
      MessageAttributes: messageAttributes
    })

    describe.each([
      ['is not JSON', '{not json', 'SnsEnvelopeMissing'],
      [
        'has an envelope whose message is not JSON',
        JSON.stringify({ Message: '{not json' }),
        'ReceivedMessageInvalid'
      ],
      [
        'is an S3 notification with no envelope',
        JSON.stringify({ Records: [{ eventSource: 'aws:s3' }] }),
        'SnsEnvelopeMissing'
      ],
      [
        'has a Message that is not a string',
        JSON.stringify({ Message: { id: 1 } }),
        'SnsEnvelopeMissing'
      ],
      ['is null', 'null', 'SnsEnvelopeMissing']
    ])('and its body %s', (_, body, errorName) => {
      const message = toMessage(body, {
        source: { DataType: 'String', StringValue: 'another-service' }
      })
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(message)
      })

      it('should not return it', () => {
        expect(result.read).toEqual({ status: 'fulfilled', value: undefined })
      })

      it('should copy it unchanged to the dead letter queue', () => {
        expect(result.deadLettered).toEqual([
          {
            QueueUrl: DEAD_LETTER_QUEUE_URL,
            MessageBody: body,
            MessageAttributes: {
              ...message.MessageAttributes,
              [FAILURE_HEADER]: expect.anything()
            }
          }
        ])
      })

      it('should say why it could not be read in its failure metadata', () => {
        expect(failureOf(result.deadLettered[0])).toMatchObject({
          error: { name: errorName },
          failedAttempts: 1,
          endpoint: 'test'
        })
      })

      it('should delete it from the service queue', () => {
        expect(result.deletedReceiptHandles).toEqual(['receipt-handle'])
      })
    })

    describe('and it cannot be sent to the dead letter queue', () => {
      const error = new QueueDoesNotExist({ message: '', $metadata: {} })
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(toMessage('{"Records":[]}'), async () => {
          throw error
        })
      })

      it('should keep it on the service queue', () => {
        expect(result.deletedReceiptHandles).toEqual([])
      })

      it('should throw the error, so the bus logs it', () => {
        expect(result.read).toEqual({ status: 'rejected', reason: error })
      })
    })

    describe('and SQS rejects the copy with failure metadata, such as for its size', () => {
      const messageAttributes = {
        source: { DataType: 'String', StringValue: 'photos' }
      }
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(
          toMessage('{"Records":[]}', messageAttributes),
          async input => {
            if (input.MessageAttributes?.[FAILURE_HEADER]) {
              throw namedError('InvalidParameterValue')
            }
          }
        )
      })

      it('should copy it to the dead letter queue without the metadata', () => {
        expect(
          result.deadLettered.map(input => input.MessageAttributes)
        ).toEqual([
          { ...messageAttributes, [FAILURE_HEADER]: expect.anything() },
          { ...messageAttributes, [FAILURE_HEADER]: expect.anything() },
          messageAttributes
        ])
      })

      it('should delete it from the service queue', () => {
        expect(result.deletedReceiptHandles).toEqual(['receipt-handle'])
      })
    })

    describe('and SQS rejects the copy until its failure metadata is shorter', () => {
      const body = 'x'.repeat(5_000)
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(toMessage(body), async input => {
          if (failureOf(input)?.error.stack) {
            throw namedError('InvalidParameterValue')
          }
        })
      })

      it('should still say why it failed, and whose it is', () => {
        expect(result.deadLettered).toHaveLength(2)
        const [full, short] = result.deadLettered.map(failureOf)
        const { stack: _stack, message, ...error } = full!.error
        expect(short).toEqual({
          ...full,
          error: { ...error, message: message.slice(0, 100) }
        })
        expect(short!.endpoint).toEqual('test')
      })
    })

    describe('and SQS rejects the copy of a replayed message that already has failure metadata', () => {
      const messageAttributes = {
        source: { DataType: 'String', StringValue: 'photos' }
      }
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        let sends = 0
        result = await readMessage(
          toMessage('{"Records":[]}', {
            ...messageAttributes,
            [FAILURE_HEADER]: {
              DataType: 'String',
              StringValue: 'an earlier failure'
            }
          }),
          async () => {
            if (++sends <= 2) {
              throw namedError('InvalidParameterValue')
            }
          }
        )
      })

      it('should not copy the old failure metadata to the dead letter queue', () => {
        expect(result.deadLettered[2].MessageAttributes).toEqual(
          messageAttributes
        )
      })
    })

    describe('and SQS rejects the copy with and without failure metadata', () => {
      const error = namedError('InvalidParameterValue')
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(toMessage('{"Records":[]}'), async () => {
          throw error
        })
      })

      it('should keep it on the service queue', () => {
        expect(result.deletedReceiptHandles).toEqual([])
        expect(result.read).toEqual({ status: 'rejected', reason: error })
      })
    })

    describe('and sending the copy is throttled', () => {
      let result: Awaited<ReturnType<typeof readMessage>>

      beforeAll(async () => {
        result = await readMessage(toMessage('{"Records":[]}'), async () => {
          throw namedError('RequestThrottled')
        })
      })

      it('should keep it rather than send it without the metadata', () => {
        expect(result.deadLettered).toHaveLength(1)
        expect(result.deletedReceiptHandles).toEqual([])
      })
    })

    describe('and it came from a message group', () => {
      const message: Message = {
        ...toMessage('{"Records":[]}'),
        Attributes: { ApproximateReceiveCount: '1', MessageGroupId: 'order-1' }
      }
      const groupOf = ({
        MessageGroupId,
        MessageDeduplicationId
      }: SendMessageCommand['input']) => ({
        MessageGroupId,
        MessageDeduplicationId
      })

      it('should keep the group in a FIFO dead letter queue, deduplicated by its message id', async () => {
        const { deadLettered, requestedAttributes } = await readMessage(
          message,
          undefined,
          `${DEAD_LETTER_QUEUE_ARN}.fifo`
        )
        expect(requestedAttributes).toContain('MessageGroupId')
        expect(deadLettered.map(groupOf)).toEqual([
          {
            MessageGroupId: 'order-1',
            MessageDeduplicationId: message.MessageId
          }
        ])
      })

      it('should not send FIFO parameters to a standard dead letter queue', async () => {
        const { deadLettered } = await readMessage(message)
        expect(deadLettered.map(groupOf)).toEqual([
          { MessageGroupId: undefined, MessageDeduplicationId: undefined }
        ])
      })
    })
  })

  describe('when returning a message to the queue', () => {
    it('should set its visibility timeout to the delay in seconds', async () => {
      const sqs = Mock.ofType<SQSClient>()
      const sut = new SqsTransport(
        {
          queueArn: 'arn:aws:sqs:us-west-2:12345678:test'
        } as SqsTransportConfiguration,
        sqs.object
      )

      sut.prepare({
        loggerFactory: (name: string) => new DebugLogger(name),
        messageSerializer
      })

      sqs
        .setup(s =>
          s.send(
            It.is(
              (command: ChangeMessageVisibilityCommand) =>
                command.input.VisibilityTimeout === 3
            ),
            It.isAny()
          )
        )
        .returns(() => ({ promise: async () => undefined }) as any)
        .verifiable(Times.once())

      await sut.returnMessage({ raw: {} } as TransportMessage<Message>, 3_000)
      sqs.verifyAll()
    })
  })

  describe('when returning a message with a delay near the limit of SQS', () => {
    const hours = 60 * 60 * 1_000
    const sqs = Mock.ofType<SQSClient>()
    let sut: SqsTransport
    let timeout: number | undefined

    beforeAll(async () => {
      sut = new SqsTransport(
        {
          queueArn: 'arn:aws:sqs:us-west-2:12345678:test'
        } as SqsTransportConfiguration,
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      await sut.initialize(withoutVerifying)

      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: unknown): Promise<any> => {
          if (command instanceof ChangeMessageVisibilityCommand) {
            timeout = command.input.VisibilityTimeout
          }
          const Body = JSON.stringify({ Message: '{"$name":"test"}' })
          return command instanceof ReceiveMessageCommand
            ? { Messages: [{ ReceiptHandle: 'receipt-handle', Body }] }
            : {}
        })
    })

    describe.each([
      ['over 12 hours', 600_000, 13 * hours, 42_570],
      ['just under 12 hours', 600_000, 12 * hours - 1_000, 42_570],
      ['and a part of a second handled', 600_001, 12 * hours, 42_569],
      ['that ends in time', 600_000, 2_500, 3],
      ['of zero', 600_000, 0, 0],
      ['and no time left', 13 * hours, 60_000, 0]
    ])('with a delay %s', (_, handlingTime, delay, expected) => {
      beforeAll(async () => {
        const clock = jest.spyOn(performance, 'now').mockReturnValue(5_000)
        const message = (await sut.readNextMessage())!
        clock.mockReturnValue(5_000 + handlingTime)
        await sut.returnMessage(message, delay)
        clock.mockRestore()
      })

      it(`should request a visibility timeout of ${expected} seconds`, () => {
        expect(timeout).toEqual(expected)
      })
    })

    describe('and the message was not received by the transport', () => {
      beforeAll(async () => {
        const message = { raw: {} } as TransportMessage<Message>
        await sut.returnMessage(message, 12 * hours)
      })

      it('should allow for it having been received 95 minutes before', () => {
        expect(timeout).toEqual(37_470)
      })
    })
  })

  describe('when a message fails that SQS refuses to hold for over 12 hours', () => {
    const hours = 60 * 60 * 1_000
    let requests: string[]
    let time: number

    /**
     * Has a transport receive a message, renew it once every third of the lease until it fails, and dead-letter it
     */
    const failAfter = async (leaseMs: number, handlingTime: number) => {
      requests = []
      time = 5_000
      const receivedAt = time
      const sqs = {
        send: async (command: { input: object }): Promise<object> => {
          requests.push(command.constructor.name)
          if (command instanceof GetQueueAttributesCommand) {
            return {
              Attributes: {
                VisibilityTimeout: `${leaseMs / 1_000}`,
                RedrivePolicy: '{"maxReceiveCount":15}'
              }
            }
          }
          if (command instanceof ReceiveMessageCommand) {
            const Body = JSON.stringify({ Message: '{"$name":"test"}' })
            return { Messages: [{ ReceiptHandle: 'receipt-handle', Body }] }
          }
          if (
            command instanceof ChangeMessageVisibilityCommand &&
            time - receivedAt + command.input.VisibilityTimeout! * 1_000 >
              12 * hours
          ) {
            throw new Error('Total VisibilityTimeout is beyond the limit')
          }
          return {}
        }
      }
      const sut = new SqsTransport(
        {
          queueArn: 'arn:aws:sqs:us-west-2:12345678:test'
        } as SqsTransportConfiguration,
        sqs as unknown as SQSClient
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      await sut.initialize(withoutVerifying)
      const message = (await sut.readNextMessage())!
      while (time + leaseMs / 3 < receivedAt + handlingTime) {
        time += leaseMs / 3
        await sut.renewLease(message).catch(() => undefined)
      }
      time = receivedAt + handlingTime
      requests = []
      await sut.fail(
        message,
        createMessageFailure(new Error('fails'), {
          failedAttempts: 1,
          endpoint: 'test',
          messageId: undefined
        })
      )
    }

    beforeEach(() => {
      jest.spyOn(performance, 'now').mockImplementation(() => time)
      jest.spyOn(Date, 'now').mockImplementation(() => time)
    })

    afterEach(() => jest.restoreAllMocks())

    it.each([
      ['a queue that hides messages for 12 hours', 12],
      ['a queue whose last renewals were refused', 4]
    ])('should dead-letter it just before then, on %s', async (_, lease) => {
      await failAfter(lease * hours, 12 * hours - 60_000)
      expect(requests).toEqual(['SendMessageCommand', 'DeleteMessageCommand'])
    })

    it('should leave it to SQS after that', async () => {
      await expect(failAfter(4 * hours, 12 * hours)).rejects.toBeInstanceOf(
        SqsMessageNoLongerHeld
      )
      expect(requests).not.toContain('SendMessageCommand')
      expect(requests).not.toContain('DeleteMessageCommand')
    })
  })

  describe('when sending a message to an address', () => {
    const messageOptions: MessageAttributes = {
      correlationId: randomUUID(),
      messageId: randomUUID(),
      replyTo: 'https://sqs.us-west-2.amazonaws.com/12345678/credit-service',
      attributes: { tenant: 'a' },
      stickyAttributes: { workflowId: 'w' }
    }
    const reply = {
      $name: 'my-app/credit-checked',
      $version: 0,
      approved: true
    } as BusMessage

    /**
     * Sends `reply` to `address` with a transport in us-west-2, and returns the SendMessage command, or the error
     */
    const sendToAddress = async (
      address: string,
      sendError?: Error
    ): Promise<{ sent?: SendMessageCommand; error?: unknown }> => {
      const sqs = Mock.ofType<SQSClient>()
      const sut = new SqsTransport(
        {
          awsAccountId: '12345678',
          awsRegion: 'us-west-2',
          queueName: 'credit-service'
        },
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      let sent: SendMessageCommand | undefined
      sqs
        .setup(s => s.config)
        .returns(
          () =>
            ({
              region: async () => 'us-west-2',
              isCustomEndpoint: false
            }) as any
        )
      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .callback((command: SendMessageCommand) => {
          sent = command
        })
        .returns(async () => {
          if (sendError) {
            throw sendError
          }
          return {} as any
        })
      try {
        await sut.sendToAddress(address, reply, messageOptions, {
          headers: { priority: 'high' }
        })
        return { sent }
      } catch (error) {
        return { sent, error }
      }
    }

    describe('with a queue url in another account', () => {
      const address =
        'https://sqs.us-west-2.amazonaws.com/87654321/orders-service'
      let sent: SendMessageCommand | undefined

      beforeAll(async () => {
        ;({ sent } = await sendToAddress(address))
      })

      it('should send it straight to that queue url', () => {
        expect(sent).toBeInstanceOf(SendMessageCommand)
        expect(sent!.input.QueueUrl).toEqual(address)
      })

      it('should wrap it in an SNS envelope that the receiving queue reads like a published message', () => {
        const envelope = JSON.parse(sent!.input.MessageBody!)
        expect(envelope).toMatchObject({
          Type: 'Notification',
          Subject: 'my-app/credit-checked'
        })
        expect(JSON.parse(envelope.Message)).toMatchObject({
          $name: 'my-app/credit-checked',
          approved: true
        })
        expect(fromMessageAttributeMap(envelope.MessageAttributes)).toEqual(
          messageOptions
        )
        expect(envelope.MessageAttributes.priority).toEqual({
          Type: 'String',
          Value: 'high'
        })
      })
    })

    describe('with a bare queue name', () => {
      let sent: SendMessageCommand | undefined

      beforeAll(async () => {
        ;({ sent } = await sendToAddress('orders-service'))
      })

      it("should resolve it in the transport's account and region", () => {
        expect(sent!.input.QueueUrl).toEqual(
          'https://sqs.us-west-2.amazonaws.com/12345678/orders-service'
        )
      })
    })

    describe('and the queue does not exist', () => {
      const address =
        'https://sqs.us-west-2.amazonaws.com/87654321/missing-service'
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await sendToAddress(
          address,
          new QueueDoesNotExist({ message: 'missing', $metadata: {} })
        ))
      })

      it('should throw EndpointNotFound, which the default recoverability policy dead-letters', () => {
        expect(error).toBeInstanceOf(EndpointNotFound)
        expect(error).toMatchObject({ transportName: 'SqsTransport' })
      })

      it('should not have the address in the error, which is logged', () => {
        expect(JSON.stringify(serializeError(error))).not.toContain(
          'missing-service'
        )
      })
    })
  })

  describe('when sending a message to a queue url in another region', () => {
    /**
     * Records the regions it creates clients for, and hands out mocked clients
     */
    class RegionRecordingSqsTransport extends SqsTransport {
      readonly createdRegions: string[] = []
      readonly regionalMocks = new Map<string, IMock<SQSClient>>()

      protected createRegionalClient(region: string): SQSClient {
        this.createdRegions.push(region)
        const client = Mock.ofType<SQSClient>()
        client
          .setup(c => c.send(It.isAny(), It.isAny()))
          .returns(async () => ({}) as any)
        this.regionalMocks.set(region, client)
        return client.object
      }

      /**
       * Calls the real factory, to check what it copies
       */
      createRealRegionalClient(region: string): SQSClient {
        return super.createRegionalClient(region)
      }
    }

    const reply = { $name: 'my-app/reply', $version: 0 } as BusMessage
    const euQueueUrl =
      'https://sqs.eu-west-1.amazonaws.com/87654321/orders-service'
    const sqs = Mock.ofType<SQSClient>()
    let sut: RegionRecordingSqsTransport

    beforeAll(async () => {
      sqs
        .setup(s => s.config)
        .returns(
          () =>
            ({
              region: async () => 'us-west-2',
              isCustomEndpoint: false
            }) as any
        )
      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async () => ({}) as any)
      sut = new RegionRecordingSqsTransport(
        {
          awsAccountId: '12345678',
          awsRegion: 'us-west-2',
          queueName: 'credit-service'
        },
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })

      await sut.sendToAddress(euQueueUrl, reply)
      await sut.sendToAddress(euQueueUrl, reply)
      await sut.sendToAddress(
        'https://sqs.us-west-2.amazonaws.com/87654321/orders-service',
        reply
      )
    })

    it("should send through a client for the queue's region, so the request is signed for it", () => {
      expect(sut.createdRegions).toEqual(['eu-west-1'])
      sut.regionalMocks.get('eu-west-1')!.verify(
        c =>
          c.send(
            It.is(
              (command: SendMessageCommand) =>
                command.input.QueueUrl === euQueueUrl
            ),
            It.isAny()
          ),
        Times.exactly(2)
      )
    })

    it("should send to a queue in the transport's own region with its own client", () => {
      sqs.verify(
        s =>
          s.send(
            It.is(
              (command: SendMessageCommand) =>
                command.input.QueueUrl ===
                'https://sqs.us-west-2.amazonaws.com/87654321/orders-service'
            ),
            It.isAny()
          ),
        Times.once()
      )
    })

    describe('and the transport is disposed', () => {
      beforeAll(async () => sut.dispose())

      it('should destroy the regional client', () => {
        sut.regionalMocks
          .get('eu-west-1')!
          .verify(c => c.destroy(), Times.once())
      })
    })

    describe('and the real factory creates the client', () => {
      const credentials = {
        accessKeyId: 'access-key',
        secretAccessKey: 'secret'
      }
      let regionalClient: SQSClient
      let region: string
      let regionalCredentials: unknown

      beforeAll(async () => {
        const transport = new RegionRecordingSqsTransport(
          { awsAccountId: '12345678', awsRegion: 'us-west-2' },
          new SQSClient({ region: 'us-west-2', credentials, maxAttempts: 7 })
        )
        regionalClient = transport.createRealRegionalClient('eu-west-1')
        region = await regionalClient.config.region()
        regionalCredentials = await regionalClient.config.credentials()
      })

      afterAll(() => regionalClient.destroy())

      it('should use the region of the queue', () => {
        expect(region).toEqual('eu-west-1')
      })

      it("should use the transport's client credentials and retry settings", async () => {
        expect(regionalCredentials).toMatchObject(credentials)
        expect(await regionalClient.config.maxAttempts()).toEqual(7)
      })
    })
  })

  describe('when sending messages to queue urls in many regions', () => {
    const MAX_REGIONAL_CLIENTS = 10
    const reply = { $name: 'my-app/reply', $version: 0 } as BusMessage

    /**
     * Records which regions' clients exist, and holds each send until the test settles it
     */
    class HeldSqsTransport extends SqsTransport {
      readonly created: string[] = []
      readonly destroyed: string[] = []
      readonly held = new Map<string, () => void>()
      /**
       * Regions whose sends wait for the test
       */
      readonly slow = new Set<string>()
      sendError: Error | undefined

      get open(): string[] {
        return this.created.filter(region => !this.destroyed.includes(region))
      }

      protected createRegionalClient(region: string): SQSClient {
        this.created.push(region)
        const client = Mock.ofType<SQSClient>()
        client
          .setup(c => c.send(It.isAny(), It.isAny()))
          .returns(async () => {
            if (this.slow.has(region)) {
              await new Promise<void>(resolve => this.held.set(region, resolve))
            }
            if (this.sendError) {
              throw this.sendError
            }
            return {} as any
          })
        client
          .setup(c => c.destroy())
          .callback(() => this.destroyed.push(region))
        return client.object
      }
    }

    const regions = (count: number) =>
      Array.from({ length: count }, (_, i) => `eu-west-${i + 1}`)

    const createSut = (clientRegion = async () => 'us-west-2') => {
      const sqs = Mock.ofType<SQSClient>()
      sqs
        .setup(s => s.config)
        .returns(
          () =>
            ({
              region: clientRegion,
              isCustomEndpoint: false
            }) as any
        )
      const sut = new HeldSqsTransport(
        { awsAccountId: '12345678', awsRegion: 'us-west-2' },
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      return sut
    }

    const sendTo = async (sut: SqsTransport, region: string) =>
      sut.sendToAddress(
        `https://sqs.${region}.amazonaws.com/87654321/orders-service`,
        reply
      )

    describe('and the transport is disposed before the region of its client is known', () => {
      let sut: HeldSqsTransport
      let error: unknown

      beforeAll(async () => {
        const region = Promise.withResolvers<string>()
        sut = createSut(async () => region.promise)
        const sending = sendTo(sut, 'eu-west-1').catch(
          (caught: unknown) => caught
        )
        await sut.dispose()
        region.resolve('us-west-2')
        error = await sending
      })

      it('should reject the send', () => {
        expect(error).toBeInstanceOf(SqsTransportDisposed)
      })

      it('should not create a client that nothing destroys', () => {
        expect(sut.created).toEqual([])
      })
    })

    describe('one after another', () => {
      const [first, second, ...others] = regions(MAX_REGIONAL_CLIENTS + 1)
      let sut: HeldSqsTransport

      beforeAll(async () => {
        sut = createSut()
        const last = others.pop()!
        for (const region of [first, second, ...others, first, last]) {
          await sendTo(sut, region)
        }
      })

      afterAll(async () => sut.dispose())

      it('should only destroy the client that was used longest ago', () => {
        expect(sut.destroyed).toEqual([second])
      })

      it('should reuse the clients it keeps', () => {
        expect(sut.created).toEqual(regions(MAX_REGIONAL_CLIENTS + 1))
      })
    })

    describe('and every send fails', () => {
      let sut: HeldSqsTransport

      beforeAll(async () => {
        sut = createSut()
        sut.sendError = new Error('getaddrinfo ENOTFOUND')
        for (const region of regions(50)) {
          await sendTo(sut, region).catch(() => undefined)
        }
      })

      afterAll(async () => sut.dispose())

      it('should keep no more clients than when they succeed', () => {
        expect(sut.created).toHaveLength(50)
        expect(sut.open).toHaveLength(MAX_REGIONAL_CLIENTS)
      })
    })

    describe('and one of them takes a long time', () => {
      const [slow, ...others] = regions(MAX_REGIONAL_CLIENTS * 2)
      let sut: HeldSqsTransport
      let destroyedWhileSending: string[]
      let destroyedAfterwards: string[]

      beforeAll(async () => {
        sut = createSut()
        sut.slow.add(slow)
        const sending = sendTo(sut, slow)
        for (const region of others) {
          await sendTo(sut, region)
        }
        destroyedWhileSending = [...sut.destroyed]
        sut.held.get(slow)!()
        await sending
        await sendTo(sut, 'ap-south-1')
        destroyedAfterwards = [...sut.destroyed]
      })

      afterAll(async () => sut.dispose())

      it('should not destroy its client while the request is in flight', () => {
        expect(destroyedWhileSending).toHaveLength(MAX_REGIONAL_CLIENTS)
        expect(destroyedWhileSending).not.toContain(slow)
      })

      it('should destroy it once the request has finished and its turn comes', () => {
        expect(destroyedAfterwards).toContain(slow)
      })
    })

    describe('all at once', () => {
      const all = regions(MAX_REGIONAL_CLIENTS + 5)
      let sut: HeldSqsTransport
      let destroyedWhileSending: string[]

      beforeAll(async () => {
        sut = createSut()
        all.forEach(region => sut.slow.add(region))
        const sending = Promise.all(all.map(async r => sendTo(sut, r)))
        while (sut.held.size < all.length) {
          await new Promise(resolve => setImmediate(resolve))
        }
        destroyedWhileSending = [...sut.destroyed]
        sut.held.forEach(finish => finish())
        await sending
      })

      afterAll(async () => sut.dispose())

      it('should send each of them without destroying a client in use', () => {
        expect(destroyedWhileSending).toEqual([])
      })

      it('should go back to its limit once they are sent', () => {
        expect(sut.open).toHaveLength(MAX_REGIONAL_CLIENTS)
      })
    })
  })

  describe('when sending a message to a queue url with a client that has a custom endpoint', () => {
    let sut: SqsTransport
    const sqs = Mock.ofType<SQSClient>()

    beforeAll(async () => {
      sqs
        .setup(s => s.config)
        .returns(
          () =>
            ({
              region: async () => 'us-east-1',
              isCustomEndpoint: true
            }) as any
        )
      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async () => ({}) as any)
      sut = new SqsTransport(
        { awsAccountId: '12345678', awsRegion: 'us-east-1' },
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      await sut.sendToAddress(
        'https://sqs.eu-west-1.amazonaws.com/87654321/orders-service',
        { $name: 'my-app/reply', $version: 0 } as BusMessage
      )
    })

    it('should send with its own client, which sends everything to the endpoint', () => {
      sqs.verify(s => s.send(It.isAny(), It.isAny()), Times.once())
    })
  })

  describe('when choosing the host of a request with a queue url', () => {
    /**
     * Records the host and signing region of each SQS request, and answers it without sending it
     */
    class HostRecordingSqsTransport extends SqsTransport {
      readonly requests: { host: string; signingRegion?: string }[] = []
      /**
       * The scheme and host of each request, and the queue url in its body
       */
      readonly targets: { origin: string; queueUrl: string }[] = []
      readonly createdRegions: string[] = []
      private readonly stopRecording = onFirstSend(SQSClient, client =>
        this.record(client)
      )

      async dispose(): Promise<void> {
        await super.dispose()
        this.stopRecording()
      }

      protected createRegionalClient(region: string): SQSClient {
        this.createdRegions.push(region)
        return super.createRegionalClient(region)
      }

      private record(client: SQSClient): void {
        client.middlewareStack.add(
          () => async args => {
            const { protocol, hostname, port, headers, body } =
              args.request as {
                protocol: string
                hostname: string
                port?: number
                headers: Record<string, string>
                body: Uint8Array
              }
            const host = port ? `${hostname}:${port}` : hostname
            const [, signingRegion] =
              /Credential=[^/]+\/\d+\/([^/]+)\//.exec(headers.authorization) ??
              []
            this.requests.push({ host, signingRegion })
            this.targets.push({
              origin: `${protocol}//${host}`,
              queueUrl: (
                JSON.parse(Buffer.from(body).toString()) as { QueueUrl: string }
              ).QueueUrl
            })
            // Only SendMessage has one
            const { MessageBody = '' } = args.input as { MessageBody?: string }
            const MD5OfMessageBody = createHash('md5')
              .update(MessageBody)
              .digest('hex')
            return {
              output: { $metadata: {}, MD5OfMessageBody },
              response: {}
            }
          },
          { step: 'finalizeRequest', priority: 'low' }
        )
      }
    }

    const sendToBothRegions = async (
      endpointUrl: string | undefined,
      sqs?: SQSClient
    ) => {
      const restoreEnvironment = isolateAwsEnvironment(endpointUrl)
      const sut = new HostRecordingSqsTransport(
        { awsAccountId: '12345678', awsRegion: 'us-west-2' },
        sqs
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      const reply = { $name: 'my-app/reply', $version: 0 } as BusMessage
      try {
        for (const region of ['us-west-2', 'eu-west-1']) {
          await sut.sendToAddress(
            `https://sqs.${region}.amazonaws.com/87654321/orders-service`,
            reply
          )
        }
      } finally {
        restoreEnvironment()
        await sut.dispose()
      }
      return sut.requests
    }

    describe('with the default client and AWS_ENDPOINT_URL', () => {
      let requests: HostRecordingSqsTransport['requests']

      beforeAll(async () => {
        requests = await sendToBothRegions('http://localhost:4566')
      })

      it("should send every request to it, signed for the queue's region", () => {
        expect(requests).toEqual([
          { host: 'localhost:4566', signingRegion: 'us-west-2' },
          { host: 'localhost:4566', signingRegion: 'eu-west-1' }
        ])
      })
    })

    describe('with the default client and no AWS_ENDPOINT_URL', () => {
      let requests: HostRecordingSqsTransport['requests']

      beforeAll(async () => {
        requests = await sendToBothRegions(undefined)
      })

      it("should send each request to the AWS endpoint of the queue's region", () => {
        expect(requests).toEqual([
          { host: 'sqs.us-west-2.amazonaws.com', signingRegion: 'us-west-2' },
          { host: 'sqs.eu-west-1.amazonaws.com', signingRegion: 'eu-west-1' }
        ])
      })
    })

    describe('with a client passed in that uses the queue url as its endpoint', () => {
      let requests: HostRecordingSqsTransport['requests']

      beforeAll(async () => {
        requests = await sendToBothRegions(
          'http://localhost:4566',
          new SQSClient({
            region: 'us-west-2',
            useQueueUrlAsEndpoint: true,
            // The SDK warns about each request it redirects
            logger: Mock.ofType<Logger>().object
          })
        )
      })

      it("should keep the client's setting in every region", () => {
        expect(requests.map(({ host }) => host)).toEqual([
          'sqs.us-west-2.amazonaws.com',
          'sqs.eu-west-1.amazonaws.com'
        ])
      })
    })

    describe('with an address chosen by the sender of the request', () => {
      const LOCALSTACK = 'http://localhost:4566'
      const QUEUE_PATH = '/123456789012/orders-service'
      const localStackUrl = `${LOCALSTACK}${QUEUE_PATH}`
      const reply = { $name: 'my-app/reply', $version: 0 } as BusMessage

      /**
       * Creates a transport in us-west-2, or `configuration`, with its own logger, in an environment with only
       * `environment` set
       */
      const createSut = (
        environment: Record<string, string> = {},
        createClient: () => SQSClient | undefined = () => undefined,
        configuration: Partial<SqsTransportConfiguration> = {}
      ) => {
        const restoreEnvironment = isolateAwsEnvironment(undefined)
        Object.assign(process.env, environment)
        const logged: unknown[] = []
        const log = (...args: unknown[]) => logged.push(args)
        const logger = {
          debug: log,
          trace: log,
          info: log,
          warn: log,
          error: log,
          fatal: log
        } as Logger
        const sut = new HostRecordingSqsTransport(
          {
            awsAccountId: '111122223333',
            awsRegion: 'us-west-2',
            queueName: 'credit-service',
            ...configuration
          },
          createClient()
        )
        sut.prepare({
          loggerFactory: () => logger,
          messageSerializer: new DefaultMessageSerializer(
            new JsonSerializer(),
            new DefaultHandlerRegistry(),
            { messages: {}, types: {} }
          )
        })
        return {
          sut,
          logged,
          dispose: async () => {
            // isolateAwsEnvironment restores each variable it cleared, which include those in `environment`
            restoreEnvironment()
            await sut.dispose()
          }
        }
      }

      const plainClient = () =>
        new SQSClient({
          region: 'us-west-2',
          // The SDK warns about each request it redirects
          logger: Mock.ofType<Logger>().object
        })

      const initialize = async (sut: SqsTransport, verifyResources: boolean) =>
        sut.initialize({
          sendOnly: false,
          handledMessageNames: [],
          topicIdentifiers: [],
          isHandled: () => false,
          verifyResources,
          autoProvision: false
        })

      const clients: [
        name: string,
        environment: Record<string, string>,
        createClient?: () => SQSClient
      ][] = [
        ['the default client', {}],
        [
          'the default client and AWS_ENDPOINT_URL',
          { AWS_ENDPOINT_URL: LOCALSTACK }
        ],
        [
          'the default client and AWS_ENDPOINT_URL_SQS',
          { AWS_ENDPOINT_URL_SQS: LOCALSTACK }
        ],
        [
          'a client passed in with an endpoint',
          {},
          () => new SQSClient({ region: 'us-west-2', endpoint: LOCALSTACK })
        ],
        [
          'a client passed in that uses the queue url as its endpoint',
          { AWS_ENDPOINT_URL: LOCALSTACK },
          plainClient
        ]
      ]

      describe.each(clients)('and %s', (_, environment, createClient) => {
        describe.each([
          ['another host', `http://internal.example:8080${QUEUE_PATH}`],
          [
            'credentials',
            `https://some-user:some-password@sqs.us-west-2.amazonaws.com${QUEUE_PATH}`
          ],
          [
            'credentials and another host',
            `https://some-user:some-password@internal.example${QUEUE_PATH}`
          ],
          [
            'an odd port',
            `https://sqs.us-west-2.amazonaws.com:8443${QUEUE_PATH}`
          ],
          [
            'the host of an S3 bucket named sqs',
            `https://sqs.s3.amazonaws.com${QUEUE_PATH}`
          ],
          [
            'a region longer than the SDK takes',
            `https://sqs.us-${'a'.repeat(59)}-1.amazonaws.com${QUEUE_PATH}`
          ],
          [
            "one of the SDK's FIPS pseudo-regions",
            `https://sqs.fips-us-east-1.amazonaws.com${QUEUE_PATH}`
          ]
        ])('which has %s', (__, address) => {
          let sut: HostRecordingSqsTransport
          let logged: unknown[]
          let sendError: unknown
          let resolveError: unknown

          beforeAll(async () => {
            const created = createSut(environment, createClient)
            ;({ sut, logged } = created)
            sendError = await sut
              .sendToAddress(address, reply)
              .catch((error: unknown) => error)
            try {
              sut.resolveReturnAddress(address)
            } catch (error) {
              resolveError = error
            }
            await created.dispose()
          })

          it('should throw ReturnAddressInvalid', () => {
            expect(sendError).toBeInstanceOf(ReturnAddressInvalid)
            expect(resolveError).toBeInstanceOf(ReturnAddressInvalid)
          })

          it('should send no request', () => {
            expect(sut.targets).toEqual([])
          })

          it('should create no client for another region', () => {
            expect(sut.createdRegions).toEqual([])
          })

          it('should not log the address, or have it in the error', () => {
            const written = JSON.stringify([
              logged,
              serializeError(sendError),
              serializeError(resolveError)
            ])
            expect(written).not.toContain('some-password')
            expect(written).not.toContain(address)
          })
        })
      })

      describe('and a client that uses the queue url as its endpoint', () => {
        let sut: HostRecordingSqsTransport

        beforeAll(async () => {
          const created = createSut({}, plainClient)
          sut = created.sut
          await sut.sendToAddress(
            `https://vpce-0a1b-c2d3.sqs.eu-west-1.vpce.amazonaws.com${QUEUE_PATH}`,
            reply
          )
          await sut.sendToAddress(
            `http://sqs.us-west-2.amazonaws.com${QUEUE_PATH}`,
            reply
          )
          await created.dispose()
        })

        it('should send to the public https endpoint of the region, with the rebuilt queue url', () => {
          expect(sut.targets).toEqual(
            ['eu-west-1', 'us-west-2'].map(region => ({
              origin: `https://sqs.${region}.amazonaws.com`,
              queueUrl: `https://sqs.${region}.amazonaws.com${QUEUE_PATH}`
            }))
          )
        })
      })

      describe.each(clients.slice(1, 4))(
        'which is a LocalStack url, and %s',
        (_, environment, createClient) => {
          let sut: HostRecordingSqsTransport

          beforeAll(async () => {
            const created = createSut(environment, createClient)
            sut = created.sut
            // Like the transport of a scheduler, it isn't initialized to receive
            await sut.sendToAddress(localStackUrl, reply)
            await created.dispose()
          })

          it('should send to LocalStack with the rebuilt queue url', () => {
            expect(sut.targets).toEqual([
              {
                origin: LOCALSTACK,
                queueUrl: `https://sqs.us-west-2.amazonaws.com${QUEUE_PATH}`
              }
            ])
          })
        }
      )

      describe.each<
        [
          name: string,
          environment: Record<string, string>,
          createClient?: () => SQSClient
        ]
      >([
        ['the default client and no endpoint', {}],
        [
          'the default client and AWS_IGNORE_CONFIGURED_ENDPOINT_URLS',
          {
            AWS_ENDPOINT_URL: LOCALSTACK,
            AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'true'
          }
        ],
        [
          'a client passed in that uses the queue url as its endpoint',
          { AWS_ENDPOINT_URL: LOCALSTACK },
          plainClient
        ],
        [
          'a client passed in with ignoreConfiguredEndpointUrls',
          { AWS_ENDPOINT_URL: LOCALSTACK },
          () =>
            new SQSClient({
              region: 'us-west-2',
              useQueueUrlAsEndpoint: false,
              ignoreConfiguredEndpointUrls: true
            })
        ]
      ])(
        "which is a LocalStack url that %s doesn't send to",
        (_, environment, createClient) => {
          let sut: HostRecordingSqsTransport
          let error: unknown

          beforeAll(async () => {
            const created = createSut(environment, createClient)
            sut = created.sut
            error = await sut
              .sendToAddress(localStackUrl, reply)
              .catch((e: unknown) => e)
            await created.dispose()
          })

          it('should throw ReturnAddressInvalid without a request', () => {
            expect(error).toBeInstanceOf(ReturnAddressInvalid)
            expect(sut.targets).toEqual([])
          })

          it('should say how to configure the client', () => {
            expect((error as ReturnAddressInvalid).help).toContain(
              'useQueueUrlAsEndpoint: false'
            )
          })
        }
      )

      describe.each([true, false])(
        'and the transport is initialized with verifyResources %s',
        verifyResources => {
          let resolved: string

          beforeAll(async () => {
            const { sut, dispose } = createSut({ AWS_ENDPOINT_URL: LOCALSTACK })
            await initialize(sut, verifyResources)
            resolved = sut.resolveReturnAddress(localStackUrl)
            await dispose()
          })

          it('should resolve a LocalStack url', () => {
            expect(resolved).toEqual(
              `https://sqs.us-west-2.amazonaws.com${QUEUE_PATH}`
            )
          })
        }
      )

      describe('and a transport in another region sends the reply that one resolved', () => {
        const address = `https://sqs.elasticmq.amazonaws.com${QUEUE_PATH}`
        let resolved: string
        let sender: HostRecordingSqsTransport
        let error: unknown

        beforeAll(async () => {
          const replier = createSut({}, undefined, { awsRegion: 'elasticmq' })
          resolved = replier.sut.resolveReturnAddress(address)
          await replier.dispose()
          const created = createSut()
          sender = created.sut
          error = await sender
            .sendToAddress(resolved, reply)
            .catch((e: unknown) => e)
          await created.dispose()
        })

        it('should resolve an address in the region of the transport', () => {
          expect(resolved).toEqual(address)
        })

        it("should reject a region that isn't the sending transport's or on AWS, without a request", () => {
          expect(error).toBeInstanceOf(ReturnAddressInvalid)
          expect(sender.targets).toEqual([])
        })
      })
    })
  })

  describe('when disposing with idle connections', () => {
    let server: Server
    let connections: Socket[]
    let restoreEnvironment: () => void

    /**
     * Sends a request to SQS and one to SNS, then disposes the transport
     */
    const sendAndDispose = async (sqs?: SQSClient, sns?: SNSClient) => {
      const sut = new SqsTransport(
        { queueArn: 'arn:aws:sqs:us-west-2:12345678:test' },
        sqs,
        sns
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      await sut.initialize(withoutVerifying)
      await sut.readNextMessage()
      await sut.publish(new TestUnprovisionedEvent())
      await sut.dispose()
    }

    beforeEach(async () => {
      connections = []
      server = createServer((request, response) => {
        const isSqs = 'x-amz-target' in request.headers
        response.end(
          isSqs
            ? '{}'
            : '<PublishResponse><PublishResult><MessageId>1</MessageId></PublishResult></PublishResponse>'
        )
      })
      server.on('connection', socket => connections.push(socket))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening')
      const { port } = server.address() as AddressInfo
      restoreEnvironment = isolateAwsEnvironment(`http://127.0.0.1:${port}`)
    })

    afterEach(() => {
      restoreEnvironment()
      server.closeAllConnections()
      server.close()
    })

    describe('of clients it created', () => {
      it('should close them', async () => {
        await sendAndDispose()
        await Promise.all(
          connections.map(
            async socket => socket.destroyed || once(socket, 'close')
          )
        )
        expect(connections).toHaveLength(2)
      })
    })

    describe('of clients it was given', () => {
      const region = 'us-west-2'
      let sqs: SQSClient
      let sns: SNSClient

      beforeEach(() => {
        sqs = new SQSClient({ region, useQueueUrlAsEndpoint: false })
        sns = new SNSClient({ region })
      })

      afterEach(() => {
        sqs.destroy()
        sns.destroy()
      })

      it('should leave them open', async () => {
        await sendAndDispose(sqs, sns)
        // On the same connections, if they're still open
        await sendAndDispose(sqs, sns)
        expect(connections).toHaveLength(2)
      })
    })
  })

  describe('when failing a message', () => {
    const sqs = Mock.ofType<SQSClient>()
    const sqsMessage: Message = {
      MessageId: randomUUID(),
      ReceiptHandle: 'receipt-handle',
      Body: JSON.stringify({ Message: '{}', MessageAttributes: {} })
    }
    const failure: MessageFailure = {
      error: { name: 'Error', message: 'Failed' },
      failedAttempts: 3,
      endpoint: 'test',
      messageId: 'message-id',
      failedAt: new Date().toISOString()
    }

    beforeAll(async () => {
      const sut = new SqsTransport(
        {
          queueArn: 'arn:aws:sqs:us-west-2:12345678:test',
          deadLetterQueueArn: DEAD_LETTER_QUEUE_ARN
        } as SqsTransportConfiguration,
        sqs.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      await sut.initialize(withoutVerifying)
      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async () => ({}) as any)

      await sut.fail({ raw: sqsMessage } as TransportMessage<Message>, failure)
    })

    it('should copy it to the dead letter queue with the failure metadata in a bus-failure attribute', () => {
      sqs.verify(
        s =>
          s.send(
            It.is(
              (command: SendMessageCommand) =>
                command instanceof SendMessageCommand &&
                command.input.QueueUrl === DEAD_LETTER_QUEUE_URL &&
                command.input.MessageBody === sqsMessage.Body &&
                command.input.MessageAttributes?.[FAILURE_HEADER]?.DataType ===
                  'String' &&
                JSON.stringify(
                  fromFailureHeader(
                    command.input.MessageAttributes?.[FAILURE_HEADER]
                      ?.StringValue
                  )
                ) === JSON.stringify(failure)
            ),
            It.isAny()
          ),
        Times.once()
      )
    })

    it('should delete it from the service queue', () => {
      sqs.verify(
        s =>
          s.send(
            It.is(
              (command: DeleteMessageCommand) =>
                command instanceof DeleteMessageCommand &&
                command.input.ReceiptHandle === sqsMessage.ReceiptHandle
            ),
            It.isAny()
          ),
        Times.once()
      )
    })
  })

  describe('when working out failed attempts from the receive count', () => {
    it.each([
      ['1', 0],
      ['4', 3],
      [undefined, 0],
      ['not a number', 0]
    ])('should turn %s into %s', (receiveCount, failedAttempts) => {
      expect(toFailedAttempts(receiveCount)).toEqual(failedAttempts)
    })
  })

  describe('when reading the endpoint name', () => {
    describe('with a queue name', () => {
      let sut: string

      beforeAll(() => {
        sut = new SqsTransport({
          awsAccountId: '123456789012',
          awsRegion: 'us-west-2',
          queueName: 'order-service'
        }).endpointName
      })

      it('should be the queue name', () => {
        expect(sut).toEqual('order-service')
      })
    })

    describe('with a queue arn', () => {
      let sut: string

      beforeAll(() => {
        sut = new SqsTransport({
          queueArn: 'arn:aws:sqs:us-west-2:123456789012:order-service'
        }).endpointName
      })

      it('should be the queue name from the arn', () => {
        expect(sut).toEqual('order-service')
      })
    })
  })

  describe('when reading the return address', () => {
    describe('with a queue name', () => {
      it('should be the url of the queue', () => {
        expect(
          new SqsTransport({
            awsAccountId: '123456789012',
            awsRegion: 'us-west-2',
            queueName: 'order-service'
          }).returnAddress
        ).toEqual(
          'https://sqs.us-west-2.amazonaws.com/123456789012/order-service'
        )
      })
    })

    describe('with a queue arn', () => {
      it('should be the url of the queue, in the account and region of the arn', () => {
        expect(
          new SqsTransport({
            queueArn: 'arn:aws:sqs:eu-west-1:123456789012:order-service'
          }).returnAddress
        ).toEqual(
          'https://sqs.eu-west-1.amazonaws.com/123456789012/order-service'
        )
      })
    })

    describe('without a queue', () => {
      it('should be undefined', () => {
        expect(
          new SqsTransport({ awsAccountId: '123456789012', awsRegion: 'x' })
            .returnAddress
        ).toBeUndefined()
      })
    })
  })

  describe('when provisioning', () => {
    const queueArn = 'arn:aws:sqs:us-west-2:123456789012:test-queue'
    const deadLetterQueueArn = 'arn:aws:sqs:us-west-2:123456789012:dlq'
    const topicArn = 'arn:aws:sns:us-west-2:123456789012:test-message'
    const sentTopicArn = 'arn:aws:sns:us-west-2:123456789012:sent-message'

    /**
     * Builds and provisions a transport against mocked SQS and SNS clients for a bus that handles `test-message`,
     * sends `sent-message` and reports `existingAttributes` for the service queue, logging to `logger` when given
     */
    const provisionTransport = async (
      configuration: Partial<SqsTransportConfiguration>,
      existingAttributes?: Record<string, string>,
      options: Partial<TransportProvisionOptions> = {},
      logger?: Logger
    ) => {
      const sqs = Mock.ofType<SQSClient>()
      const sns = Mock.ofType<SNSClient>()

      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(
          async (command: any) =>
            (command instanceof GetQueueAttributesCommand
              ? { Attributes: existingAttributes }
              : {}) as any
        )
      sns
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: any): Promise<any> => {
          if (command instanceof CreateTopicCommand) {
            return {
              TopicArn: `arn:aws:sns:us-west-2:123456789012:${command.input.Name}`
            }
          }
          return {}
        })

      const sut = new SqsTransport(
        {
          queueArn,
          awsAccountId: '123456789012',
          awsRegion: 'us-west-2',
          ...configuration
        },
        sqs.object,
        sns.object
      )
      sut.prepare({
        loggerFactory: (name: string) => logger ?? new DebugLogger(name),
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      const plan = await sut.provision({
        sendOnly: false,
        ...handledMessages,
        messageNames: ['test-message', 'sent-message'],
        sendsAnyMessage: false,
        dryRun: false,
        ...options
      })

      return { sut, sqs, sns, plan }
    }

    describe('with queue attributes that match the configuration', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ sqs, sns, plan } = await provisionTransport(
          {},
          {
            VisibilityTimeout: '30',
            // SQS doesn't preserve key order or value types in the redrive policy
            RedrivePolicy: JSON.stringify({
              deadLetterTargetArn: deadLetterQueueArn,
              maxReceiveCount: '15'
            })
          }
        ))
      })

      it('should create each topic once', () => {
        for (const name of ['test-message', 'sent-message']) {
          sns.verify(
            s =>
              s.send(
                It.is(
                  (command: any) =>
                    command instanceof CreateTopicCommand &&
                    command.input.Name === name
                ),
                It.isAny()
              ),
            Times.once()
          )
        }
      })

      it('should create the dead letter queue and the service queue', () => {
        for (const name of ['dlq', 'test-queue']) {
          sqs.verify(
            s =>
              s.send(
                It.is(
                  (command: any) =>
                    command instanceof CreateQueueCommand &&
                    command.input.QueueName === name
                ),
                It.isAny()
              ),
            Times.once()
          )
        }
      })

      it('should only subscribe the queue to the topics it handles', () => {
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SubscribeCommand &&
                  command.input.TopicArn === topicArn &&
                  command.input.Endpoint === queueArn
              ),
              It.isAny()
            ),
          Times.once()
        )
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SubscribeCommand &&
                  command.input.TopicArn === sentTopicArn
              ),
              It.isAny()
            ),
          Times.never()
        )
      })

      it('should set the generated queue policy', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SetQueueAttributesCommand &&
                  JSON.parse(command.input.Attributes?.Policy ?? '{}')
                    .Statement?.[0]?.Condition?.StringLike?.[
                    'aws:SourceArn'
                  ] === 'arn:aws:sns:us-west-2:123456789012:*'
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should request the configured attributes', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof GetQueueAttributesCommand &&
                  !!command.input.AttributeNames?.includes(
                    'VisibilityTimeout'
                  ) &&
                  !!command.input.AttributeNames?.includes('RedrivePolicy')
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should not set the service queue attributes', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SetQueueAttributesCommand &&
                  command.input.Attributes?.Policy === undefined
              ),
              It.isAny()
            ),
          Times.never()
        )
      })

      it('should return each resource it provisions', () => {
        expect(
          plan.resources.map(({ type, name }) => `${type} ${name}`)
        ).toEqual([
          `sns-topic ${topicArn}`,
          `sns-topic ${sentTopicArn}`,
          `sqs-queue ${deadLetterQueueArn}`,
          `sqs-queue ${queueArn}`,
          `sns-subscription ${topicArn} -> ${queueArn}`,
          `sqs-queue-policy ${queueArn}`
        ])
      })

      it('should return the IAM policy it needs at runtime', () => {
        expect(plan.runtimePermissions).toMatchObject({
          format: 'iam-policy',
          document: {
            Version: '2012-10-17',
            Statement: expect.arrayContaining([
              expect.objectContaining({
                Action: ['sns:Publish'],
                Resource: [topicArn, sentTopicArn]
              }),
              expect.objectContaining({
                Action: [
                  'sqs:ReceiveMessage',
                  'sqs:DeleteMessage',
                  'sqs:ChangeMessageVisibility',
                  'sqs:GetQueueAttributes'
                ],
                Resource: [queueArn]
              }),
              expect.objectContaining({
                Action: ['sqs:SendMessage'],
                Resource: [deadLetterQueueArn]
              }),
              expect.objectContaining({
                Action: ['sqs:GetQueueUrl'],
                Resource: [deadLetterQueueArn, queueArn]
              }),
              expect.objectContaining({
                Action: ['sns:ListSubscriptionsByTopic'],
                Resource: [topicArn]
              })
            ])
          }
        })
      })
    })

    describe('with verifyQueuePolicy', () => {
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ plan } = await provisionTransport({ verifyQueuePolicy: true }))
      })

      it("should need permission to read the queues' attributes at runtime, to check the policy", () => {
        expect(plan.runtimePermissions?.document).toMatchObject({
          Statement: expect.arrayContaining([
            expect.objectContaining({
              Action: ['sqs:GetQueueUrl', 'sqs:GetQueueAttributes'],
              Resource: [deadLetterQueueArn, queueArn]
            })
          ])
        })
      })
    })

    describe('with queue attributes that differ from the configuration', () => {
      let sqs: IMock<SQSClient>

      beforeAll(async () => {
        ;({ sqs } = await provisionTransport(
          {},
          {
            VisibilityTimeout: '60',
            RedrivePolicy: JSON.stringify({
              maxReceiveCount: 15,
              deadLetterTargetArn: deadLetterQueueArn
            })
          }
        ))
      })

      it('should set only the changed attributes', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SetQueueAttributesCommand &&
                  command.input.Attributes?.VisibilityTimeout === '30' &&
                  command.input.Attributes?.RedrivePolicy === undefined
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('with zero values configured', () => {
      let sqs: IMock<SQSClient>
      let sut: SqsTransport

      beforeAll(async () => {
        ;({ sut, sqs } = await provisionTransport({
          visibilityTimeout: 0,
          waitTimeSeconds: 0
        }))
        await sut.readNextMessage()
      })

      it('should create the service queue with a visibility timeout of 0', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof CreateQueueCommand &&
                  command.input.QueueName === 'test-queue' &&
                  command.input.Attributes?.VisibilityTimeout === '0'
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should receive messages with a wait time of 0', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof ReceiveMessageCommand &&
                  command.input.WaitTimeSeconds === 0
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('with a message retention period configured', () => {
      let sqs: IMock<SQSClient>

      beforeAll(async () => {
        ;({ sqs } = await provisionTransport({ messageRetentionPeriod: 60 }))
      })

      it('should create the dead letter queue with that retention period', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof CreateQueueCommand &&
                  command.input.QueueName === 'dlq' &&
                  command.input.Attributes?.MessageRetentionPeriod === '60'
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('with a queue policy configured', () => {
      const queuePolicy = '{"Version":"2012-10-17","Statement":[]}'
      let sqs: IMock<SQSClient>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ sqs, plan } = await provisionTransport({ queuePolicy }))
      })

      it('should set that policy', () => {
        sqs.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SetQueueAttributesCommand &&
                  command.input.Attributes?.Policy === queuePolicy
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should return that policy in the plan', () => {
        expect(
          plan.resources.find(({ type }) => type === 'sqs-queue-policy')
            ?.properties
        ).toEqual({ policy: JSON.parse(queuePolicy) })
      })
    })

    describe('and it is a dry run', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ sqs, sns, plan } = await provisionTransport({}, undefined, {
          dryRun: true
        }))
      })

      it('should not call SQS or SNS', () => {
        sqs.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
        sns.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
      })

      it('should return the plan', () => {
        expect(plan.resources).toHaveLength(6)
      })
    })

    describe('and the transport only sends', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ sqs, sns, plan } = await provisionTransport(
          { queueArn: undefined },
          undefined,
          { sendOnly: true }
        ))
      })

      it('should create a topic for each message', () => {
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof CreateTopicCommand),
              It.isAny()
            ),
          Times.exactly(2)
        )
      })

      it('should create no queue or subscription', () => {
        sqs.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof SubscribeCommand),
              It.isAny()
            ),
          Times.never()
        )
      })

      it('should only need permission to publish to its topics', () => {
        expect(plan.runtimePermissions?.document).toEqual({
          Version: '2012-10-17',
          Statement: [
            {
              Sid: 'PublishMessages',
              Effect: 'Allow',
              Action: ['sns:Publish'],
              Resource: [topicArn, sentTopicArn]
            }
          ]
        })
      })
    })

    describe('and the transport only sends, with a queueArn and another awsRegion', () => {
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ plan } = await provisionTransport(
          { awsRegion: 'eu-west-1' },
          undefined,
          { sendOnly: true }
        ))
      })

      it("should use topics in the ARN's region", () => {
        expect(plan.resources.map(({ name }) => name)).toEqual([
          topicArn,
          sentTopicArn
        ])
      })
    })

    describe('and the bus is a scheduler', () => {
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ plan } = await provisionTransport(
          { queueArn: undefined },
          undefined,
          {
            sendOnly: true,
            messageNames: [],
            sendsAnyMessage: true,
            dryRun: true
          }
        ))
      })

      it('should need permission to publish to any topic, since it sends any stored message', () => {
        expect(plan.runtimePermissions?.document).toEqual({
          Version: '2012-10-17',
          Statement: [
            expect.objectContaining({
              Action: ['sns:Publish'],
              Resource: ['arn:aws:sns:us-west-2:123456789012:*']
            })
          ]
        })
      })
    })

    describe.each([
      [
        'adds a fixed prefix',
        (name: string) => `production-${name.replace(/[^a-zA-Z0-9_-]/g, '-')}`,
        'arn:aws:sns:us-west-2:123456789012:production-*'
      ],
      [
        'adds a suffix',
        (name: string) => `${name.replace(/[^a-zA-Z0-9_-]/g, '-')}-production`,
        'arn:aws:sns:us-west-2:123456789012:*'
      ]
    ])(
      'and the bus is a scheduler whose resolveTopicName %s',
      (_, resolveTopicName, publishTarget) => {
        let plan: ProvisioningPlan

        beforeAll(async () => {
          ;({ plan } = await provisionTransport(
            { queueArn: undefined, resolveTopicName },
            undefined,
            {
              sendOnly: true,
              messageNames: [],
              sendsAnyMessage: true,
              dryRun: true
            }
          ))
        })

        it(`should need permission to publish to ${publishTarget}`, () => {
          expect(plan.runtimePermissions?.document).toMatchObject({
            Statement: [{ Action: ['sns:Publish'], Resource: [publishTarget] }]
          })
        })
      }
    )

    describe('and the bus is a scheduler whose resolveTopicName throws for unknown message names', () => {
      const knownTopicNames: Record<string, string> = {
        'test-message': 'production-test-message'
      }
      const resolveTopicName = (name: string) => {
        const topicName = knownTopicNames[name]
        if (!topicName) {
          throw new Error(`Unknown message ${name}`)
        }
        return topicName
      }
      let logger: IMock<Logger>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        logger = Mock.ofType<Logger>()
        ;({ plan } = await provisionTransport(
          { queueArn: undefined, resolveTopicName },
          undefined,
          {
            sendOnly: true,
            messageNames: [],
            sendsAnyMessage: true,
            dryRun: true
          },
          logger.object
        ))
      })

      it('should need permission to publish to any topic', () => {
        expect(plan.runtimePermissions?.document).toMatchObject({
          Statement: [
            {
              Action: ['sns:Publish'],
              Resource: ['arn:aws:sns:us-west-2:123456789012:*']
            }
          ]
        })
      })

      it('should warn that the publish permission covers every topic', () => {
        logger.verify(
          l =>
            l.warn(
              It.is((message: string) =>
                message.includes("Couldn't find a topic name prefix")
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })

    describe('and a custom handler subscribes to a topic managed outside the bus', () => {
      const externalTopicArn =
        'arn:aws:sns:us-west-2:999999999999:partner-events'
      let sns: IMock<SNSClient>
      let plan: ProvisioningPlan

      beforeAll(async () => {
        ;({ sns, plan } = await provisionTransport({}, undefined, {
          handledMessageNames: ['test-message'],
          topicIdentifiers: [externalTopicArn]
        }))
      })

      it('should subscribe to it', () => {
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof SubscribeCommand &&
                  command.input.TopicArn === externalTopicArn
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should not create it', () => {
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof CreateTopicCommand &&
                  command.input.Name === 'partner-events'
              ),
              It.isAny()
            ),
          Times.never()
        )
      })

      it('should only plan its subscription', () => {
        expect(
          plan.resources.filter(({ name }) => name.includes(externalTopicArn))
        ).toEqual([
          {
            type: 'sns-subscription',
            name: `${externalTopicArn} -> ${queueArn}`,
            properties: {
              topicArn: externalTopicArn,
              protocol: 'sqs',
              endpoint: queueArn,
              externalTopic: true
            }
          }
        ])
      })

      it('should not need permission to publish to it', () => {
        const statements = (
          plan.runtimePermissions?.document as {
            Statement: { Action: string[]; Resource: string[] }[]
          }
        ).Statement
        expect(
          statements.find(({ Action }) => Action.includes('sns:Publish'))
            ?.Resource
        ).not.toContain(externalTopicArn)
      })
    })

    describe('and a message is published with auto provisioning', () => {
      let sns: IMock<SNSClient>

      beforeAll(async () => {
        let sut: SqsTransport
        ;({ sut, sns } = await provisionTransport({}))
        await sut.initialize({
          sendOnly: false,
          ...handledMessages,
          isHandled: () => false,
          verifyResources: false,
          autoProvision: true
        })
        await sut.publish(
          Object.assign(new TestUnprovisionedEvent(), { $name: 'sent-message' })
        )
      })

      it('should not create a topic it has already provisioned', () => {
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof CreateTopicCommand &&
                  command.input.Name === 'sent-message'
              ),
              It.isAny()
            ),
          Times.once()
        )
      })
    })
  })

  describe('when initializing', () => {
    const queueArn = 'arn:aws:sqs:us-west-2:123456789012:test-queue'
    const topicArn = 'arn:aws:sns:us-west-2:123456789012:test-message'

    const externalTopicArn = 'arn:aws:sns:us-west-2:999999999999:partner-events'

    /**
     * Builds and initializes a transport against mocked SQS and SNS clients for a bus that handles `test-message`
     * and a custom handler's external topic. Each queue, topic or subscription named in `missing` doesn't exist, and
     * reading the external topic's subscriptions is refused unless `external-allowed` is in it.
     */
    const initializeTransport = async (
      options: Partial<TransportInitializationOptions>,
      missing: string[] = [],
      configuration: Partial<SqsTransportConfiguration> = {},
      queueAttributes: Record<string, string> = {},
      listSubscriptions?: (
        input: ListSubscriptionsByTopicCommandInput
      ) => Promise<Partial<ListSubscriptionsByTopicResponse>>
    ) => {
      const sqs = Mock.ofType<SQSClient>()
      const sns = Mock.ofType<SNSClient>()

      sqs
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: any): Promise<any> => {
          if (
            command instanceof GetQueueUrlCommand &&
            missing.includes(command.input.QueueName!)
          ) {
            throw new QueueDoesNotExist({ message: 'missing', $metadata: {} })
          }
          if (command instanceof GetQueueAttributesCommand) {
            return { Attributes: queueAttributes }
          }
          return {}
        })
      sns
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: any): Promise<any> => {
          if (command instanceof ListSubscriptionsByTopicCommand) {
            if (listSubscriptions) {
              return listSubscriptions(command.input)
            }
            if (missing.includes(command.input.TopicArn!)) {
              throw Object.assign(new Error('Topic does not exist'), {
                name: 'NotFoundException'
              })
            }
            if (
              command.input.TopicArn === externalTopicArn &&
              !missing.includes('external-allowed')
            ) {
              throw Object.assign(new Error('Not authorized'), {
                name: 'AuthorizationErrorException'
              })
            }
            return {
              Subscriptions: missing.includes('subscription')
                ? []
                : [{ Protocol: 'sqs', Endpoint: queueArn }]
            }
          }
          return {}
        })

      const sut = new SqsTransport(
        {
          queueArn,
          awsAccountId: '123456789012',
          awsRegion: 'us-west-2',
          ...configuration
        },
        sqs.object,
        sns.object
      )
      sut.prepare({
        loggerFactory: (name: string) => new DebugLogger(name),
        messageSerializer: new DefaultMessageSerializer(
          new JsonSerializer(),
          new DefaultHandlerRegistry(),
          { messages: {}, types: {} }
        )
      })
      const error = await sut
        .initialize({
          sendOnly: false,
          handledMessageNames: ['test-message'],
          topicIdentifiers: [externalTopicArn],
          isHandled: () => false,
          verifyResources: true,
          autoProvision: false,
          ...options
        })
        .then(() => undefined)
        .catch((e: unknown) => e)

      return { sut, sqs, sns, error }
    }

    /**
     * Whether any command that creates or changes a resource was sent
     */
    const isProvisioningCommand = (command: unknown): boolean =>
      command instanceof CreateQueueCommand ||
      command instanceof SetQueueAttributesCommand ||
      command instanceof CreateTopicCommand ||
      command instanceof SubscribeCommand

    describe('and every resource exists', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let error: unknown

      beforeAll(async () => {
        ;({ sqs, sns, error } = await initializeTransport({}))
      })

      it('should succeed', () => {
        expect(error).toBeUndefined()
      })

      it('should check each queue and subscription exists', () => {
        for (const queueName of ['test-queue', 'dlq']) {
          sqs.verify(
            s =>
              s.send(
                It.is(
                  (command: any) =>
                    command instanceof GetQueueUrlCommand &&
                    command.input.QueueName === queueName &&
                    command.input.QueueOwnerAWSAccountId === '123456789012'
                ),
                It.isAny()
              ),
            Times.once()
          )
        }
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command instanceof ListSubscriptionsByTopicCommand &&
                  command.input.TopicArn === topicArn
              ),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should not check the topics of messages it only sends', () => {
        sns.verify(
          s =>
            s.send(
              It.is(
                (command: any) =>
                  command.input?.TopicArn ===
                  'arn:aws:sns:us-west-2:123456789012:sent-message'
              ),
              It.isAny()
            ),
          Times.never()
        )
      })

      it('should create or change nothing', () => {
        sqs.verify(
          s =>
            s.send(
              It.is((command: any) => isProvisioningCommand(command)),
              It.isAny()
            ),
          Times.never()
        )
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => isProvisioningCommand(command)),
              It.isAny()
            ),
          Times.never()
        )
      })
    })

    describe('and its subscription is on a later page of a topic', () => {
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await initializeTransport(
          {},
          [],
          {},
          {},
          async ({ NextToken }) =>
            NextToken === 'page-2'
              ? { Subscriptions: [{ Protocol: 'sqs', Endpoint: queueArn }] }
              : {
                  Subscriptions: [
                    { Protocol: 'sqs', Endpoint: `${queueArn}-of-another` }
                  ],
                  NextToken: 'page-2'
                }
        ))
      })

      it('should succeed', () => {
        expect(error).toBeUndefined()
      })
    })

    describe('and there are more subscriptions than it checks at once', () => {
      const topicArns = Array.from(
        { length: 25 },
        (_, i) => `arn:aws:sns:us-west-2:999999999999:partner-${i}`
      )
      const requests = countRequestsInFlight()
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await initializeTransport(
          {
            handledMessageNames: [],
            topicIdentifiers: topicArns
          },
          [],
          {},
          {},
          async () => {
            await requests.answer()
            return { Subscriptions: [{ Protocol: 'sqs', Endpoint: queueArn }] }
          }
        ))
      })

      it('should check them all, ten at a time', () => {
        expect(error).toBeUndefined()
        expect(requests.total).toEqual(topicArns.length)
        expect(requests.mostInFlight).toEqual(10)
      })
    })

    describe('and resources are missing', () => {
      let error: unknown

      beforeAll(async () => {
        ;({ error } = await initializeTransport({}, [
          'dlq',
          topicArn,
          'external-allowed',
          'subscription'
        ]))
      })

      it('should throw ResourcesNotProvisioned naming each of them', () => {
        expect(error).toBeInstanceOf(ResourcesNotProvisioned)
        expect(error).toMatchObject({
          adapterName: 'SqsTransport',
          missingResources: [
            'SQS queue arn:aws:sqs:us-west-2:123456789012:dlq',
            `SNS topic ${topicArn}`,
            `SNS subscription of ${queueArn} to ${topicArn}`,
            `SNS subscription of ${queueArn} to ${externalTopicArn}`
          ]
        })
      })
    })

    describe('and the transport only sends', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let error: unknown

      beforeAll(async () => {
        ;({ sqs, sns, error } = await initializeTransport({ sendOnly: true }, [
          topicArn
        ]))
      })

      it('should check nothing', () => {
        expect(error).toBeUndefined()
        sqs.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
        sns.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
      })
    })

    describe('and the queue policy is checked', () => {
      describe('without a policy', () => {
        let error: unknown

        beforeAll(async () => {
          ;({ error } = await initializeTransport({}, [], {
            verifyQueuePolicy: true
          }))
        })

        it('should throw ResourcesNotProvisioned naming the policy', () => {
          expect(error).toMatchObject({
            missingResources: [`SQS queue policy of ${queueArn}`]
          })
        })
      })

      describe('with a policy', () => {
        let error: unknown

        beforeAll(async () => {
          ;({ error } = await initializeTransport(
            {},
            [],
            { verifyQueuePolicy: true },
            { Policy: '{}' }
          ))
        })

        it('should succeed', () => {
          expect(error).toBeUndefined()
        })
      })
    })

    describe('and resources are not verified', () => {
      let sqs: IMock<SQSClient>
      let sns: IMock<SNSClient>
      let error: unknown

      beforeAll(async () => {
        ;({ sqs, sns, error } = await initializeTransport(
          { verifyResources: false },
          ['dlq', topicArn]
        ))
      })

      it('should not call SQS or SNS', () => {
        expect(error).toBeUndefined()
        sqs.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
        sns.verify(s => s.send(It.isAny(), It.isAny()), Times.never())
      })
    })

    describe('and a message is published', () => {
      describe('without auto provisioning', () => {
        let sns: IMock<SNSClient>

        beforeAll(async () => {
          let sut: SqsTransport
          ;({ sut, sns } = await initializeTransport({}))
          await sut.publish(new TestUnprovisionedEvent())
        })

        it('should not create its topic', () => {
          sns.verify(
            s =>
              s.send(
                It.is((command: any) => command instanceof CreateTopicCommand),
                It.isAny()
              ),
            Times.never()
          )
        })
      })

      describe('with auto provisioning', () => {
        let sns: IMock<SNSClient>

        beforeAll(async () => {
          let sut: SqsTransport
          ;({ sut, sns } = await initializeTransport({
            verifyResources: false,
            autoProvision: true
          }))
          await sut.publish(new TestUnprovisionedEvent())
          await sut.publish(new TestUnprovisionedEvent())
        })

        it('should create its topic the first time', () => {
          sns.verify(
            s =>
              s.send(
                It.is(
                  (command: any) =>
                    command instanceof CreateTopicCommand &&
                    command.input.Name === 'test-unprovisioned-event'
                ),
                It.isAny()
              ),
            Times.once()
          )
        })
      })

      describe('with auto provisioning, and creating its topic fails the first time', () => {
        const creationError = new Error('Rate exceeded')
        let firstPublish: Promise<void>
        let sns: IMock<SNSClient>

        beforeAll(async () => {
          let sut: SqsTransport
          ;({ sut, sns } = await initializeTransport({
            verifyResources: false,
            autoProvision: true
          }))
          let creations = 0
          sns.reset()
          sns
            .setup(s => s.send(It.isAny(), It.isAny()))
            .returns(async (command: any): Promise<any> => {
              if (command instanceof CreateTopicCommand && ++creations === 1) {
                throw creationError
              }
              return {}
            })
          firstPublish = sut.publish(new TestUnprovisionedEvent())
          await firstPublish.catch(() => undefined)
          await sut.publish(new TestUnprovisionedEvent())
        })

        it('should reject the publish', async () => {
          await expect(firstPublish).rejects.toBe(creationError)
        })

        it('should create it on the next publish', () => {
          sns.verify(
            s =>
              s.send(
                It.is((command: any) => command instanceof CreateTopicCommand),
                It.isAny()
              ),
            Times.exactly(2)
          )
        })
      })
    })
  })

  describe('when pruning', () => {
    const queueArn = 'arn:aws:sqs:us-west-2:123456789012:test-queue'
    const otherQueueArn = 'arn:aws:sqs:us-west-2:123456789012:other-queue'
    const topicArn = (name: string) =>
      `arn:aws:sns:us-west-2:123456789012:${name}`
    const subscription = (
      topic: string,
      endpoint = queueArn,
      subscriptionArn = `${topicArn(topic)}:${randomUUID()}`
    ) => ({
      TopicArn: topicArn(topic),
      Protocol: 'sqs',
      Endpoint: endpoint,
      SubscriptionArn: subscriptionArn
    })
    const handledMessages = {
      handledMessageNames: ['test-message'],
      topicIdentifiers: [topicArn('external-topic')]
    }

    // The first page has the bus' own subscriptions and other queues'; the second the orphaned ones
    const pages = [
      {
        Subscriptions: [
          subscription('test-message'),
          subscription('external-topic'),
          subscription('removed-message', otherQueueArn),
          { ...subscription('removed-message'), Protocol: 'lambda' }
        ],
        NextToken: 'page-2'
      },
      {
        Subscriptions: [
          subscription('removed-message'),
          subscription('removed-external-topic'),
          subscription('pending-topic', queueArn, 'PendingConfirmation'),
          subscription('raw-topic'),
          subscription('filtered-topic'),
          subscription('redriven-topic'),
          subscription('role-topic'),
          subscription('gone-topic')
        ]
      }
    ]
    const subscriptionArnOf = (topic: string) =>
      pages[1].Subscriptions.find(
        ({ TopicArn }) => TopicArn === topicArn(topic)
      )!.SubscriptionArn
    // Subscriptions set up by something other than the bus, or removed since they were listed
    const subscriptionAttributes = (
      subscriptionArn: string
    ): Record<string, string> | undefined => {
      if (subscriptionArn === subscriptionArnOf('gone-topic')) {
        return undefined
      }
      const handMade: Record<string, Record<string, string>> = {
        [subscriptionArnOf('raw-topic')]: { RawMessageDelivery: 'true' },
        [subscriptionArnOf('filtered-topic')]: {
          RawMessageDelivery: 'false',
          FilterPolicy: '{"type":["a"]}'
        },
        [subscriptionArnOf('redriven-topic')]: {
          RedrivePolicy: '{"deadLetterTargetArn":"arn"}'
        },
        [subscriptionArnOf('role-topic')]: {
          SubscriptionRoleArn: 'arn:aws:iam::123456789012:role/r'
        }
      }
      return handMade[subscriptionArn] ?? { RawMessageDelivery: 'false' }
    }

    const pruneTransport = async (
      options: Partial<TransportPruneOptions>,
      failToUnsubscribe: string[] = []
    ) => {
      const sns = Mock.ofType<SNSClient>()
      sns
        .setup(s => s.send(It.isAny(), It.isAny()))
        .returns(async (command: any): Promise<any> => {
          if (command instanceof ListSubscriptionsCommand) {
            return command.input.NextToken === 'page-2' ? pages[1] : pages[0]
          }
          if (command instanceof GetSubscriptionAttributesCommand) {
            const attributes = subscriptionAttributes(
              command.input.SubscriptionArn!
            )
            if (!attributes) {
              throw Object.assign(new Error('Subscription does not exist'), {
                name: 'NotFoundException'
              })
            }
            return { Attributes: attributes }
          }
          if (
            command instanceof UnsubscribeCommand &&
            failToUnsubscribe.includes(command.input.SubscriptionArn!)
          ) {
            throw Object.assign(new Error('Not authorized'), {
              name: 'AuthorizationErrorException'
            })
          }
          return {}
        })
      const sut = new SqsTransport(
        { queueArn },
        Mock.ofType<SQSClient>().object,
        sns.object
      )
      sut.prepare({
        loggerFactory: () => Mock.ofType<Logger>().object,
        messageSerializer
      })
      const plan = await sut.prune({
        ...handledMessages,
        messageNames: ['test-message', 'sent-message'],
        apply: false,
        keep: [],
        allowMissing: false,
        ...options
      })
      return { sns, plan }
    }

    describe('without apply', () => {
      let sns: IMock<SNSClient>
      let plan: PruningPlan

      beforeAll(async () => {
        ;({ sns, plan } = await pruneTransport({}))
      })

      it("should list the queue's subscriptions to topics it no longer handles, across every page", () => {
        expect(plan.adapter).toEqual('SqsTransport')
        expect(plan.removed).toEqual([])
        expect(plan.failed).toEqual([])
        expect(plan.notFound).toEqual([])
        expect(plan.resources.map(({ name }) => name)).toEqual([
          `${topicArn('removed-message')} -> ${queueArn}`,
          `${topicArn('removed-external-topic')} -> ${queueArn}`
        ])
        expect(plan.resources[0]).toMatchObject({
          type: 'sns-subscription',
          properties: {
            topicArn: topicArn('removed-message'),
            protocol: 'sqs',
            endpoint: queueArn,
            subscriptionArn: pages[1].Subscriptions[0].SubscriptionArn
          }
        })
      })

      it("should leave subscriptions the bus doesn't make: raw, filtered, with a redrive policy or a role", () => {
        for (const topic of [
          'raw-topic',
          'filtered-topic',
          'redriven-topic',
          'role-topic',
          'gone-topic'
        ]) {
          expect(
            plan.resources.map(({ properties }) => properties?.topicArn)
          ).not.toContain(topicArn(topic))
        }
      })

      it('should not unsubscribe anything', () => {
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof UnsubscribeCommand),
              It.isAny()
            ),
          Times.never()
        )
      })
    })

    describe('with apply', () => {
      let sns: IMock<SNSClient>
      let plan: PruningPlan

      beforeAll(async () => {
        ;({ sns, plan } = await pruneTransport({ apply: true }))
      })

      it('should unsubscribe each orphaned subscription of the queue', () => {
        expect(plan.removed).toEqual(plan.resources)
        expect(plan.removed).toHaveLength(2)
        for (const orphaned of pages[1].Subscriptions.slice(0, 2)) {
          sns.verify(
            s =>
              s.send(
                It.is(
                  (command: any) =>
                    command instanceof UnsubscribeCommand &&
                    command.input.SubscriptionArn === orphaned.SubscriptionArn
                ),
                It.isAny()
              ),
            Times.once()
          )
        }
      })

      it("should leave the bus' own, other queues' and pending subscriptions", () => {
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof UnsubscribeCommand),
              It.isAny()
            ),
          Times.exactly(2)
        )
      })
    })

    describe('with apply and what was approved', () => {
      let sns: IMock<SNSClient>
      let plan: PruningPlan
      const approvedGone = {
        type: 'sns-subscription',
        name: `${topicArn('already-removed')} -> ${queueArn}`,
        properties: {
          topicArn: topicArn('already-removed'),
          protocol: 'sqs',
          endpoint: queueArn,
          subscriptionArn: `${topicArn('already-removed')}:${randomUUID()}`
        }
      }

      beforeAll(async () => {
        ;({ sns, plan } = await pruneTransport({
          apply: true,
          only: [
            {
              type: 'sns-subscription',
              name: 'removed-message',
              properties: {
                subscriptionArn: subscriptionArnOf('removed-message')
              }
            },
            approvedGone
          ]
        }))
      })

      it('should only unsubscribe what was approved and is still found', () => {
        expect(
          plan.removed.map(({ properties }) => properties?.topicArn)
        ).toEqual([topicArn('removed-message')])
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof UnsubscribeCommand),
              It.isAny()
            ),
          Times.once()
        )
      })

      it('should report what was approved but is no longer found', () => {
        expect(plan.notFound).toEqual([approvedGone])
      })
    })

    describe('with apply, when one fails to be unsubscribed', () => {
      let sns: IMock<SNSClient>
      let plan: PruningPlan

      beforeAll(async () => {
        ;({ sns, plan } = await pruneTransport({ apply: true }, [
          subscriptionArnOf('removed-message')
        ]))
      })

      it('should still unsubscribe the others', () => {
        sns.verify(
          s =>
            s.send(
              It.is((command: any) => command instanceof UnsubscribeCommand),
              It.isAny()
            ),
          Times.exactly(2)
        )
        expect(
          plan.removed.map(({ properties }) => properties?.topicArn)
        ).toEqual([topicArn('removed-external-topic')])
      })

      it('should report the one that failed, with its error', () => {
        expect(plan.failed).toHaveLength(1)
        expect(plan.failed[0].resource.properties?.topicArn).toEqual(
          topicArn('removed-message')
        )
        expect((plan.failed[0].error as Error).message).toEqual(
          'Not authorized'
        )
      })
    })

    describe('and what is on the broker does not match the configuration', () => {
      const ownArn = 'arn:aws:sqs:us-west-2:123456789012:orders'
      const own = (name: string) => `arn:aws:sns:us-west-2:123456789012:${name}`
      const partner = (name: string) =>
        `arn:aws:sns:us-west-2:210987654321:${name}`
      const subscribed = (TopicArn: string, id: string = randomUUID()) => ({
        TopicArn,
        Protocol: 'sqs',
        Endpoint: ownArn,
        SubscriptionArn: ['PendingConfirmation', 'Deleted'].includes(id)
          ? id
          : `${TopicArn}:${id}`
      })
      const notAuthorized = () =>
        Object.assign(new Error('Not authorized'), {
          name: 'AuthorizationErrorException'
        })

      /**
       * Prunes a queue with apply, on a broker with the given pages of subscriptions
       */
      const pruneOrders = async ({
        pages,
        handled = ['app/a'],
        external = [],
        configuration = {},
        options = {},
        failOnPage,
        listByTopic = () => ({ Subscriptions: [] }),
        readAttributes = () => ({
          Attributes: { RawMessageDelivery: 'false' }
        }),
        unsubscribe = async () => undefined
      }: {
        pages: ReturnType<typeof subscribed>[][]
        handled?: string[]
        external?: string[]
        configuration?: Partial<SqsTransportConfiguration>
        options?: Partial<TransportPruneOptions>
        failOnPage?: number
        listByTopic?: (topicArn: string) => object
        readAttributes?: () => object
        unsubscribe?: () => Promise<void>
      }) => {
        const unsubscribed: string[] = []
        const sns = Mock.ofType<SNSClient>()
        sns
          .setup(s => s.send(It.isAny(), It.isAny()))
          .returns(async (command: any): Promise<any> => {
            if (command instanceof ListSubscriptionsCommand) {
              const page = Number(command.input.NextToken ?? 0)
              if (page === failOnPage) {
                throw Object.assign(new Error('Rate exceeded'), {
                  name: 'ThrottledException'
                })
              }
              return {
                Subscriptions: pages[page],
                NextToken: page + 1 < pages.length ? `${page + 1}` : undefined
              }
            }
            if (command instanceof ListSubscriptionsByTopicCommand) {
              return listByTopic(command.input.TopicArn!)
            }
            if (command instanceof GetSubscriptionAttributesCommand) {
              return readAttributes()
            }
            if (command instanceof UnsubscribeCommand) {
              await unsubscribe()
              unsubscribed.push(command.input.SubscriptionArn!)
              return {}
            }
            throw new Error(`Unexpected ${command.constructor.name}`)
          })
        const logger = Mock.ofType<Logger>()
        const sut = new SqsTransport(
          { queueArn: ownArn, ...configuration },
          Mock.ofType<SQSClient>().object,
          sns.object
        )
        sut.prepare({
          loggerFactory: () => logger.object,
          messageSerializer
        })
        const result = await sut
          .prune({
            handledMessageNames: handled,
            topicIdentifiers: external,
            messageNames: handled,
            apply: true,
            keep: [],
            allowMissing: false,
            ...options
          })
          .then(
            plan => ({ plan, error: undefined }),
            (error: unknown) => ({ plan: undefined, error })
          )
        return { ...result, unsubscribed, logger }
      }
      type Outcome = Awaited<ReturnType<typeof pruneOrders>>

      describe('and the stage prefix of its topics is missing', () => {
        const pages = [
          [
            subscribed(own('prod-app-a'), '1'),
            subscribed(own('prod-app-b'), '2')
          ]
        ]
        const configuration = {
          resolveTopicName: (name: string) =>
            `dev-${name.replace(/[^a-zA-Z0-9]/g, '-')}`
        }
        const handled = ['app/a', 'app/b']

        describe('without allowMissing', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({ pages, configuration, handled })
          })

          it('should refuse, naming each missing subscription', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect(
              (outcome.error as PruneResourcesMissing).missingResources
            ).toEqual([
              expect.stringContaining(own('dev-app-a')),
              expect.stringContaining(own('dev-app-b'))
            ])
          })

          it('should remove nothing', () => {
            expect(outcome.unsubscribed).toEqual([])
          })
        })

        describe('with allowMissing', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages,
              configuration,
              handled,
              options: { allowMissing: true }
            })
          })

          it('should prune anyway', () => {
            expect(outcome.unsubscribed).toEqual([
              `${own('prod-app-a')}:1`,
              `${own('prod-app-b')}:2`
            ])
          })
        })
      })

      describe('and a renamed topic was not provisioned', () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [[subscribed(own('app-a')), subscribed(own('old-app-b'))]],
            handled: ['app/a', 'app/b'],
            options: { apply: false }
          })
        })

        it('should refuse even to report the old one', () => {
          expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
          expect(
            (outcome.error as PruneResourcesMissing).missingResources
          ).toHaveLength(1)
        })
      })

      describe('and a subscription it needs is still pending', () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [
              [
                subscribed(own('app-a')),
                subscribed(partner('new-events'), 'PendingConfirmation'),
                subscribed(own('app-b'))
              ]
            ],
            external: [partner('new-events')]
          })
        })

        it('should refuse, removing nothing', () => {
          expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
          expect(outcome.unsubscribed).toEqual([])
        })
      })

      describe("and another account's topic it needs is not listed", () => {
        const pages = [
          [subscribed(own('app-a')), subscribed(own('app-b'), '1')]
        ]
        const external = [partner('events')]

        describe('and the topic lists its subscription', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages,
              external,
              listByTopic: topicArn => ({
                Subscriptions: [subscribed(topicArn)]
              })
            })
          })

          it('should prune', () => {
            expect(outcome.unsubscribed).toEqual([`${own('app-b')}:1`])
          })
        })

        describe('and the topic does not have its subscription', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({ pages, external })
          })

          it('should refuse, removing nothing', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect(outcome.unsubscribed).toEqual([])
          })
        })

        describe("and the topic's subscriptions can't be read", () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages,
              external,
              listByTopic: () => {
                throw notAuthorized()
              }
            })
          })

          it('should warn, and prune', () => {
            outcome.logger.verify(
              l =>
                l.warn(
                  It.isAnyString(),
                  It.isObjectWith({ topicArn: external[0] })
                ),
              Times.once()
            )
            expect(outcome.unsubscribed).toEqual([`${own('app-b')}:1`])
          })
        })

        describe('and the topic is in another region', () => {
          const otherRegion = 'arn:aws:sns:eu-west-1:123456789012:events'
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({ pages, external: [otherRegion] })
          })

          it('should warn, and prune', () => {
            outcome.logger.verify(
              l =>
                l.warn(
                  It.isAnyString(),
                  It.isObjectWith({ topicArn: otherRegion })
                ),
              Times.once()
            )
            expect(outcome.unsubscribed).toEqual([`${own('app-b')}:1`])
          })
        })
      })

      describe('and its topics are in a central account, without their stage prefix', () => {
        const configuration = {
          resolveTopicArn: (_: string, __: string, name: string) =>
            partner(name)
        }
        const denied = () => {
          throw notAuthorized()
        }

        describe("and the topics' subscriptions can't be read", () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages: [
                [
                  subscribed(partner('prod-app-a')),
                  subscribed(partner('prod-app-b'))
                ]
              ],
              handled: ['app/a', 'app/b'],
              configuration,
              listByTopic: denied
            })
          })

          it('should refuse, naming those it could not check', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect(
              (outcome.error as PruneResourcesMissing).missingResources
            ).toEqual([
              expect.stringContaining(partner('app-a')),
              expect.stringContaining(partner('app-b'))
            ])
            expect((outcome.error as Error).message).toContain(
              "couldn't be checked"
            )
          })

          it('should remove nothing', () => {
            expect(outcome.unsubscribed).toEqual([])
          })
        })

        describe("and only a custom handler's topic there can't be checked", () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages: [
                [
                  subscribed(partner('app-a')),
                  subscribed(partner('prod-events'))
                ]
              ],
              external: [partner('events')],
              configuration,
              listByTopic: denied
            })
          })

          it('should refuse, since its live subscription would look orphaned', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect(outcome.unsubscribed).toEqual([])
          })
        })
      })

      describe('and its topics are in another region, without their stage prefix', () => {
        const inOtherRegion = (name: string) =>
          `arn:aws:sns:us-east-1:123456789012:${name}`
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [
              [
                subscribed(inOtherRegion('prod-app-a')),
                subscribed(inOtherRegion('prod-app-b'))
              ]
            ],
            handled: ['app/a', 'app/b'],
            configuration: {
              resolveTopicArn: (_: string, __: string, name: string) =>
                inOtherRegion(name)
            }
          })
        })

        it('should refuse, removing nothing', () => {
          expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
          expect(outcome.unsubscribed).toEqual([])
        })
      })

      describe('and a topic it needs is listed as deleted', () => {
        describe('and as confirmed', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages: [
                [
                  subscribed(own('app-a'), 'Deleted'),
                  subscribed(own('app-a')),
                  subscribed(own('app-b'), '1')
                ]
              ]
            })
          })

          it('should prune', () => {
            expect(outcome.error).toBeUndefined()
            expect(outcome.unsubscribed).toEqual([`${own('app-b')}:1`])
          })
        })

        describe('without a confirmed subscription', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages: [
                [
                  subscribed(own('app-a'), 'Deleted'),
                  subscribed(own('app-b'), '1')
                ]
              ]
            })
          })

          it('should refuse, removing nothing', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect(outcome.unsubscribed).toEqual([])
          })
        })
      })

      describe('and it was subscribed by hand to topics of another account and region', () => {
        const otherRegion = 'arn:aws:sns:eu-west-1:123456789012:app-a'
        const pages = [
          [
            subscribed(own('app-a')),
            subscribed(partner('app-a')),
            subscribed(otherRegion),
            subscribed(own('app-b'), '1')
          ]
        ]

        describe('and it handles messages', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({ pages })
          })

          it('should leave them, with a warning', () => {
            expect(outcome.unsubscribed).toEqual([`${own('app-b')}:1`])
            outcome.logger.verify(
              l =>
                l.warn(
                  It.isAnyString(),
                  It.isObjectWith({
                    topicArns: [partner('app-a'), otherRegion]
                  })
                ),
              Times.once()
            )
          })
        })

        describe('and it handles nothing', () => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({ pages, handled: [] })
          })

          it("should only prune the topics of its queue's account and region", () => {
            expect(outcome.unsubscribed).toHaveLength(2)
            expect(outcome.unsubscribed).toContain(`${own('app-b')}:1`)
          })
        })
      })

      describe('and it was subscribed by hand to a topic of its own account', () => {
        const pages = [
          [subscribed(own('app-a')), subscribed(own('partner-events'))]
        ]

        describe.each(['partner-events', own('partner-events')])(
          'and it is told to keep %s',
          name => {
            let outcome: Outcome

            beforeAll(async () => {
              outcome = await pruneOrders({ pages, options: { keep: [name] } })
            })

            it('should leave it', () => {
              expect(outcome.plan?.resources).toEqual([])
              expect(outcome.unsubscribed).toEqual([])
            })
          }
        )

        describe.each([
          { and: 'and the topic to keep is mistyped', allowMissing: false },
          {
            and: 'and the topic to keep is mistyped, with allowMissing',
            allowMissing: true
          }
        ])('$and', ({ allowMissing }) => {
          let outcome: Outcome

          beforeAll(async () => {
            outcome = await pruneOrders({
              pages,
              options: {
                keep: ['partner-evnts'],
                allowMissing
              }
            })
          })

          it('should refuse, removing nothing', () => {
            expect(outcome.error).toBeInstanceOf(PruneResourcesMissing)
            expect((outcome.error as PruneResourcesMissing).message).toContain(
              'partner-evnts'
            )
            expect(outcome.unsubscribed).toEqual([])
          })
        })
      })

      describe('and it has more subscriptions to remove than it removes at once', () => {
        const orphaned = Array.from({ length: 25 }, (_, i) =>
          subscribed(own(`removed-${i}`))
        )
        const reads = countRequestsInFlight()
        const removals = countRequestsInFlight()
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [[subscribed(own('app-a')), ...orphaned]],
            readAttributes: async () => {
              await reads.answer()
              return { Attributes: { RawMessageDelivery: 'false' } }
            },
            unsubscribe: removals.answer
          })
        })

        it('should check them all, ten at a time', () => {
          expect(reads.total).toEqual(orphaned.length)
          expect(reads.mostInFlight).toEqual(10)
        })

        it('should remove them all, ten at a time', () => {
          expect(outcome.unsubscribed).toHaveLength(orphaned.length)
          expect(removals.mostInFlight).toEqual(10)
        })
      })

      describe('and something else removes a subscription once it is found', () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [[subscribed(own('app-a')), subscribed(own('app-b'))]],
            // LocalStack accepts this, so it can't show how SNS answers
            unsubscribe: async () => {
              throw Object.assign(new Error('Subscription does not exist'), {
                name: 'NotFoundException'
              })
            }
          })
        })

        it('should report it as removed', () => {
          expect(outcome.plan?.failed).toEqual([])
          expect(
            outcome.plan?.removed.map(({ properties }) => properties?.topicArn)
          ).toEqual([own('app-b')])
        })
      })

      describe('and listing the subscriptions fails part way', () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [
              [subscribed(own('app-a')), subscribed(own('app-b'))],
              [subscribed(own('app-c'))]
            ],
            failOnPage: 1
          })
        })

        it('should fail, removing nothing', () => {
          expect(outcome.error).toMatchObject({ name: 'ThrottledException' })
          expect(outcome.unsubscribed).toEqual([])
        })
      })

      describe("and a subscription's attributes can't be read", () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [[subscribed(own('app-a')), subscribed(own('app-b'))]],
            readAttributes: () => {
              throw notAuthorized()
            }
          })
        })

        it('should fail, removing nothing', () => {
          expect(outcome.error).toMatchObject({
            name: 'AuthorizationErrorException'
          })
          expect(outcome.unsubscribed).toEqual([])
        })
      })

      describe("and a subscription's attributes are left out of the response", () => {
        let outcome: Outcome

        beforeAll(async () => {
          outcome = await pruneOrders({
            pages: [[subscribed(own('app-a')), subscribed(own('app-b'))]],
            readAttributes: () => ({})
          })
        })

        it('should leave it, with a warning', () => {
          expect(outcome.plan?.resources).toEqual([])
          expect(outcome.unsubscribed).toEqual([])
          outcome.logger.verify(
            l => l.warn(It.isAnyString(), It.isAny()),
            Times.once()
          )
        })
      })
    })
  })

  describe('when the clients are mocks that only know PublishCommand', () => {
    const Sent = defineEvent('sent-event')()
    let sns: IMock<SNSClient>
    let bus: BusInstance

    beforeEach(async () => {
      sns = Mock.ofType<SNSClient>()
      sns
        .setup(s =>
          s.send(
            It.is((command: any) => command instanceof PublishCommand),
            It.isAny()
          )
        )
        .returns(async () => ({ MessageId: 'sent', $metadata: {} }))
      bus = Bus.configure()
        .withLogger(() => Mock.ofType<Logger>().object)
        .withTransport(
          new SqsTransport(
            {
              awsRegion: 'us-east-1',
              awsAccountId: '123456789012',
              queueName: 'orders'
            },
            Mock.ofType<SQSClient>().object,
            sns.object
          )
        )
        .withResourceVerification(false)
        .asSendOnly()
        .build()
      await bus.initialize()
    })

    afterEach(async () => {
      jest.useRealTimers()
      await bus.dispose()
    })

    const verifyPublishes = (count: number) =>
      sns.verify(
        s =>
          s.send(
            It.is((command: any) => command instanceof PublishCommand),
            It.isAny()
          ),
        Times.exactly(count)
      )

    it('should publish each of several messages that are sent at once', async () => {
      await Promise.all([1, 2, 3].map(async () => bus.publish(Sent())))
      verifyPublishes(3)
    })

    it('should publish while a test uses fake timers', async () => {
      jest.useFakeTimers()
      await bus.publish(Sent())
      verifyPublishes(1)
    })
  })

  describe('when a bus without message types lists what it sends', () => {
    const Handled = defineCommand('handled-command')()
    const Sent = defineEvent('sent-event')<{ at: Date }>()
    let bus: BusInstance
    let logger: IMock<Logger>
    let plan: ProvisioningPlan

    // A dry run doesn't connect to anything
    beforeAll(async () => {
      logger = Mock.ofType<Logger>()
      bus = Bus.configure()
        .withLogger(() => logger.object)
        .withTransport(
          new SqsTransport({
            awsRegion: 'us-east-1',
            awsAccountId: '123456789012',
            queueName: 'orders'
          })
        )
        .withHandler(handlerFor(Handled, () => undefined))
        .withSentMessages(Sent)
        .build()
      ;[plan] = await bus.provision({ dryRun: true })
    })

    afterAll(async () => bus.dispose())

    it('should plan a topic for a message it only sends', () => {
      expect(
        plan.resources
          .filter(({ type }) => type === 'sns-topic')
          .map(({ name }) => name)
      ).toEqual(
        expect.arrayContaining([
          'arn:aws:sns:us-east-1:123456789012:handled-command',
          'arn:aws:sns:us-east-1:123456789012:sent-event'
        ])
      )
    })

    it('should allow the service to send it', () => {
      expect(JSON.stringify(plan.runtimePermissions)).toContain(
        'arn:aws:sns:us-east-1:123456789012:sent-event'
      )
    })

    it('should not warn about messages it does not know', () => {
      logger.verify(l => l.warn(It.isAny(), It.isAny()), Times.never())
      logger.verify(l => l.warn(It.isAny()), Times.never())
    })
  })
})
