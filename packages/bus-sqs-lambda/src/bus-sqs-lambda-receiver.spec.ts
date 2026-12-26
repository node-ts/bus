import {
  JsonSerializer,
  MessageSerializer,
  ReceivedMessageFailure,
  TransportMessage
} from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import { SnsEnvelopeMissing } from '@node-ts/bus-sqs'
import { SQSRecord } from 'aws-lambda'
import { BusSqsLambdaReceiver } from './bus-sqs-lambda-receiver'
import { UnreadableSqsRecord } from './error'
import { SqsLambdaRecord } from './sqs-lambda-record'

const attributePayload = {
  Records: [
    {
      messageId: '4b9a650d-00fa-4f86-a4f2-d57661155b94',
      receiptHandle:
        'AQEByTon76mjc9w6jPFA+C1P3bOC5B6ayx1ap0VVvTbCy9w0Patfwnc0y8qHPFFPCxkiszTHkRhHBiLgrkeQ32rRCRz0ZJr1mL7ekYnKS/GndtwKAw/hBZW2vKFiHc9bMxG6DmlBkeNc9QmIGdJRplYhIEmDUd3ckuU7FegGvODiwfTpjxe5bz2Q7T7aS85iKJ6ZTtAIZiHhLKOQYwxkAqXiCB4nOsFYRul+rSLfw3oDhUgG9mqEJZnPqdkifUFFEwaGzx6q9HIOLB/J6S8ZDxoLTR2yOJESnBywZJzzHUuADBOn1IBImOxV3vfpHSAuxgibZSuz1vlFV50x3l6i14t/RQZsujnLn/w+1w0XpW2//0AmGrZvib+YfHDZQ2UjgzDbVPED+zJtpH1wYw5HzP/4jg==',
      body:
        '{\n' +
        '  "Type" : "Notification",\n' +
        '  "MessageId" : "31fe335f-39c7-5124-bcf7-6c634835eb49",\n' +
        '  "TopicArn" : "arn:aws:sns:us-west-2:339712791595:zerodual-staging-audit-create-audit-log",\n' +
        '  "Subject" : "audit/create-audit-log",\n' +
        '  "Message" : "{\\"id\\":\\"8c6bc223-5437-4de8-b999-8a742d65784b\\",\\"userId\\":\\"e04010bd-e2fa-492f-b680-54e586680da2\\",\\"ip\\":\\"dc71:b6ca:6974:bff9:c17c:2fe3:5de1:deb3\\",\\"operations\\":[],\\"metadata\\":{},\\"$name\\":\\"audit/create-audit-log\\",\\"$version\\":0,\\"createdAt\\":\\"2024-08-18T22:03:27.780Z\\"}",\n' +
        '  "Timestamp" : "2024-08-18T22:03:30.355Z",\n' +
        '  "SignatureVersion" : "1",\n' +
        '  "Signature" : "...",\n' +
        '  "SigningCertURL" : "https://sns.us-west-2.amazonaws.com/SimpleNotificationService-...",\n' +
        '  "UnsubscribeURL" : "https://sns.us-west-2.amazonaws.com/?Action=Unsubscribe&SubscriptionArn=...",\n' +
        '  "MessageAttributes" : {\n' +
        '    "correlationId" : {"Type":"String","Value":"e3808fce-9b66-4596-b528-479b72e598fe"},\n' +
        '    "messageId" : {"Type":"String","Value":"0c9a3a5e-6f43-4b8e-9d0c-2b1f6f4e8a17"},\n' +
        '    "sentAt" : {"Type":"String","Value":"2024-08-18T22:03:30.123Z"},\n' +
        '    "replyTo" : {"Type":"String","Value":"audit-service"},\n' +
        '    "stickyAttributes.x-sticky-attribute" : {"Type":"String","Value":"baz"},\n' +
        '    "attributes.x-foo-attribute" : {"Type":"String","Value":"bar"}\n' +
        '  }\n' +
        '}',
      attributes: {
        ApproximateReceiveCount: '1',
        SentTimestamp: '1545082650636',
        SenderId: 'AIDAIENQZJOLO23YVJ4VO',
        ApproximateFirstReceiveTimestamp: '1545082650649'
      },
      messageAttributes: {},
      md5OfBody: 'f54bafbb90f2526eeecbed33fe71d668',
      eventSource: 'aws:sqs',
      eventSourceARN: 'arn:aws:sqs:us-west-2:339712791595:temp-sqs',
      awsRegion: 'us-west-2'
    }
  ]
}

class TestMessageSerializer extends MessageSerializer {
  serialize<MessageType extends Message>(message: MessageType): string {
    return JSON.stringify(message)
  }
  deserialize<MessageType extends Message>(
    serializedMessage: string
  ): MessageType {
    return JSON.parse(serializedMessage)
  }
}

describe('BusSqsLambdaReceiver', () => {
  const receiver = new BusSqsLambdaReceiver()
  const serializer = new TestMessageSerializer(
    new JsonSerializer(),
    {} as any,
    {
      messages: {},
      types: {}
    }
  )

  describe('when lambda receives a message with attributes', () => {
    let attributes: MessageAttributes
    let messages: TransportMessage<SqsLambdaRecord>[]

    beforeAll(async () => {
      messages = await receiver.receive(attributePayload, serializer)
      attributes = messages[0].attributes
    })

    it('should parse out the body', () => {
      expect(messages).toHaveLength(1)
      expect(messages[0].domainMessage).toMatchObject({
        id: '8c6bc223-5437-4de8-b999-8a742d65784b',
        userId: 'e04010bd-e2fa-492f-b680-54e586680da2',
        ip: 'dc71:b6ca:6974:bff9:c17c:2fe3:5de1:deb3',
        operations: [],
        metadata: {},
        $name: 'audit/create-audit-log',
        $version: 0,
        createdAt: '2024-08-18T22:03:27.780Z'
      })
    })

    it('should parse out the correlationId', () => {
      expect(attributes.correlationId).toEqual(
        'e3808fce-9b66-4596-b528-479b72e598fe'
      )
    })

    it('should parse out the messageId and sentAt', () => {
      expect(attributes).toMatchObject({
        messageId: '0c9a3a5e-6f43-4b8e-9d0c-2b1f6f4e8a17',
        sentAt: '2024-08-18T22:03:30.123Z'
      })
    })

    it('should parse out the return address', () => {
      expect(attributes.replyTo).toEqual('audit-service')
    })

    it('should keep the SQS message id as the transport message id', () => {
      expect(messages[0].id).toEqual('4b9a650d-00fa-4f86-a4f2-d57661155b94')
    })

    it('should count no failed attempts on the first receive', () => {
      expect(messages[0].failedAttempts).toEqual(0)
    })

    it('should parse out attributes', () => {
      expect(attributes.attributes).toMatchObject({ 'x-foo-attribute': 'bar' })
    })

    it('should parse out sticky attributes', () => {
      expect(attributes.stickyAttributes).toMatchObject({
        'x-sticky-attribute': 'baz'
      })
    })

    it('should keep the lambda record as the raw message', () => {
      expect(messages[0].raw).toMatchObject(attributePayload.Records[0])
    })

    it('should add the AWS SDK fields that SqsTransport uses to return and fail messages', () => {
      const record = attributePayload.Records[0]
      expect(messages[0].raw).toMatchObject({
        MessageId: record.messageId,
        ReceiptHandle: record.receiptHandle,
        Body: record.body,
        MD5OfBody: record.md5OfBody,
        Attributes: { ApproximateReceiveCount: '1' },
        MessageAttributes: {}
      })
    })
  })

  describe('when lambda receives a record that has been received before', () => {
    let message: TransportMessage<SqsLambdaRecord>

    beforeAll(async () => {
      const record = {
        ...attributePayload.Records[0],
        attributes: {
          ...attributePayload.Records[0].attributes,
          ApproximateReceiveCount: '4'
        }
      } as SQSRecord
      ;[message] = await receiver.receive({ Records: [record] }, serializer)
    })

    it('should count one failed attempt for each earlier receive', () => {
      expect(message.failedAttempts).toEqual(3)
    })
  })

  describe('when lambda receives a record with SQS message attributes', () => {
    let raw: SqsLambdaRecord

    beforeAll(async () => {
      const record = {
        ...attributePayload.Records[0],
        messageAttributes: {
          text: { stringValue: 'value', dataType: 'String' },
          binary: {
            binaryValue: Buffer.from('bytes').toString('base64'),
            dataType: 'Binary'
          }
        }
      } as SQSRecord
      const [message] = await receiver.receive(
        { Records: [record] },
        serializer
      )
      raw = message.raw
    })

    it('should map string attributes to the AWS SDK shape', () => {
      expect(raw.MessageAttributes!.text).toMatchObject({
        DataType: 'String',
        StringValue: 'value'
      })
    })

    it('should decode base64 binary attributes', () => {
      expect(raw.MessageAttributes!.binary.DataType).toEqual('Binary')
      expect(
        Buffer.from(raw.MessageAttributes!.binary.BinaryValue!).toString()
      ).toEqual('bytes')
    })
  })

  describe('when lambda receives a batch with records that cannot be read', () => {
    const toRecord = (messageId: string, body: string): SQSRecord =>
      ({ ...attributePayload.Records[0], messageId, body }) as SQSRecord
    const unreadableIds = [
      'not-json',
      'no-envelope',
      'message-not-json',
      'null'
    ]
    let messages: TransportMessage<SqsLambdaRecord>[]

    beforeAll(async () => {
      messages = await receiver.receive(
        {
          Records: [
            toRecord('not-json', '{not json'),
            toRecord('no-envelope', '{"Records":[{"eventSource":"aws:s3"}]}'),
            toRecord('readable', attributePayload.Records[0].body),
            toRecord('message-not-json', '{"Message":"{not json"}'),
            toRecord('null', 'null')
          ]
        },
        serializer
      )
    })

    it('should still read the other records', () => {
      const readable = messages.find(({ id }) => id === 'readable')!
      expect(readable.domainMessage.$name).toEqual('audit/create-audit-log')
    })

    it('should mark only the unreadable records with why, so the bus fails only them', () => {
      const unreadable = messages.filter(({ readError }) => readError)
      expect(unreadable.map(({ id }) => id)).toEqual(unreadableIds)
      unreadable.forEach(({ id, readError }) => {
        expect(readError).toBeInstanceOf(UnreadableSqsRecord)
        expect((readError as UnreadableSqsRecord).messageId).toEqual(id)
      })
    })

    it('should give the unreadable records a placeholder message, so reading it from a failure is safe', () => {
      expect(
        messages
          .filter(({ readError }) => readError)
          .map(({ domainMessage }) => domainMessage.$name)
      ).toEqual(
        unreadableIds.map(() => '@node-ts/bus-sqs-lambda/unreadable-record')
      )
    })

    it('should keep the cause', () => {
      const causeOf = (index: number) =>
        (messages[index].readError as UnreadableSqsRecord).cause
      expect(causeOf(0)).toMatchObject({ name: 'SyntaxError' })
      expect(causeOf(1)).toBeInstanceOf(SnsEnvelopeMissing)
    })

    it('should keep the record as the raw message, so it can be reported to Lambda', () => {
      expect(messages[0].raw).toMatchObject({
        messageId: 'not-json',
        body: '{not json'
      })
    })
  })

  describe('when the batch has been handled', () => {
    const toMessage = (
      messageId: string,
      record: Partial<SQSRecord> = {}
    ): TransportMessage<SqsLambdaRecord> => ({
      id: messageId,
      domainMessage: {} as Message,
      attributes: { attributes: {}, stickyAttributes: {} },
      raw: { messageId, ...record } as SqsLambdaRecord,
      failedAttempts: 0
    })

    const toFailure = (
      message: TransportMessage<SqsLambdaRecord>
    ): ReceivedMessageFailure<TransportMessage<SqsLambdaRecord>> => ({
      message,
      error: new Error(message.id)
    })

    /**
     * Settles a batch, returning what the receiver resolved or rejected with and the ids of the records it deleted
     */
    const settleBatch = async (
      sut: BusSqsLambdaReceiver,
      failed: TransportMessage<SqsLambdaRecord>[],
      handled: TransportMessage<SqsLambdaRecord>[]
    ) => {
      const deletedIds: (string | undefined)[] = []
      const [outcome] = await Promise.allSettled([
        sut.toReceiveResult(failed.map(toFailure), {
          handled,
          deleteMessages: async messages => {
            deletedIds.push(...messages.map(({ id }) => id))
          }
        })
      ])
      return { outcome, deletedIds }
    }
    type SettledBatch = Awaited<ReturnType<typeof settleBatch>>

    describe('with reportBatchItemFailures enabled', () => {
      const sut = new BusSqsLambdaReceiver({ reportBatchItemFailures: true })

      describe('and some records failed', () => {
        let result: SettledBatch

        beforeAll(async () => {
          result = await settleBatch(
            sut,
            [toMessage('a'), toMessage('b')],
            [toMessage('c')]
          )
        })

        it('should report only the failed records', () => {
          expect(result.outcome).toEqual({
            status: 'fulfilled',
            value: {
              batchItemFailures: [
                { itemIdentifier: 'a' },
                { itemIdentifier: 'b' }
              ]
            }
          })
        })

        it('should leave the handled records for Lambda to delete', () => {
          expect(result.deletedIds).toEqual([])
        })
      })

      describe('and no records failed', () => {
        let result: SettledBatch

        beforeAll(async () => {
          result = await settleBatch(sut, [], [toMessage('a')])
        })

        it('should report no failures', () => {
          expect(result.outcome).toEqual({
            status: 'fulfilled',
            value: { batchItemFailures: [] }
          })
        })
      })
    })

    describe('without reportBatchItemFailures enabled', () => {
      const sut = new BusSqsLambdaReceiver()

      describe('and some records failed', () => {
        let result: SettledBatch

        beforeAll(async () => {
          result = await settleBatch(
            sut,
            [toMessage('a'), toMessage('b')],
            [toMessage('c'), toMessage('d')]
          )
        })

        it('should throw the first error so the invocation fails', () => {
          expect(result.outcome).toEqual({
            status: 'rejected',
            reason: new Error('a')
          })
        })

        it('should delete the handled records', () => {
          expect(result.deletedIds).toEqual(['c', 'd'])
        })
      })

      describe('and no records failed', () => {
        let result: SettledBatch

        beforeAll(async () => {
          result = await settleBatch(sut, [], [toMessage('a')])
        })

        it('should return nothing', () => {
          expect(result.outcome).toEqual({
            status: 'fulfilled',
            value: undefined
          })
        })

        it('should leave the handled records for Lambda to delete', () => {
          expect(result.deletedIds).toEqual([])
        })
      })

      describe('and the records have message group ids', () => {
        const inGroup = (
          queueName: string,
          messageGroupId: string,
          position: number
        ) =>
          toMessage(`${messageGroupId}-${position}`, {
            eventSourceARN: `arn:aws:sqs:us-west-2:000000000000:${queueName}`,
            attributes: {
              MessageGroupId: messageGroupId,
              // Longer than a number can hold exactly, and with a digit more from the third record on
              SequenceNumber: (
                99999999999999999997n + BigInt(position)
              ).toString()
            } as SQSRecord['attributes']
          })

        const settleGroups = async (queueName: string) =>
          settleBatch(
            sut,
            [inGroup(queueName, 'a', 2)],
            [
              inGroup(queueName, 'a', 1),
              inGroup(queueName, 'a', 3),
              inGroup(queueName, 'a', 4),
              inGroup(queueName, 'b', 5)
            ]
          )

        describe('and come from a FIFO queue', () => {
          let result: SettledBatch

          beforeAll(async () => {
            result = await settleGroups('orders.fifo')
          })

          it('should keep the records that follow a failed one in its group', () => {
            expect(result.deletedIds).toEqual(['a-1', 'b-5'])
          })
        })

        describe('and an unreadable record in a FIFO queue comes before handled ones', () => {
          let result: SettledBatch

          beforeAll(async () => {
            const unreadable = inGroup('orders.fifo', 'a', 1)
            const [message] = await receiver.receive(
              { Records: [{ ...unreadable.raw, body: '{not json' }] },
              serializer
            )
            result = await settleBatch(
              sut,
              [message],
              [inGroup('orders.fifo', 'a', 2), inGroup('orders.fifo', 'b', 3)]
            )
          })

          it('should delete the handled records, which would never be handled after it', () => {
            expect(result.deletedIds).toEqual(['a-2', 'b-3'])
          })
        })

        describe('and come from a standard queue', () => {
          let result: SettledBatch

          beforeAll(async () => {
            result = await settleGroups('orders')
          })

          it('should delete every handled record, since the queue has no order', () => {
            expect(result.deletedIds).toEqual(['a-1', 'a-3', 'a-4', 'b-5'])
          })
        })
      })
    })
  })
})
