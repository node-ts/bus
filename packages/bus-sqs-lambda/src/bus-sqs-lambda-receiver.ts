import {
  MessageSerializer,
  ReceivedBatch,
  ReceivedMessageFailure,
  Receiver,
  TransportMessage
} from '@node-ts/bus-core'
import {
  fromMessageAttributeMap,
  parseSnsEnvelope,
  toFailedAttempts
} from '@node-ts/bus-sqs'
import type { SQSBatchResponse, SQSEvent } from 'aws-lambda'
import { BusSqsLambdaReceiverConfiguration } from './bus-sqs-lambda-receiver-configuration'
import { SqsLambdaRecord } from './sqs-lambda-record'
import { toSqsLambdaRecord } from './to-sqs-lambda-record'
import { UnreadableMessage } from './unreadable-message'

/**
 * Whether a record comes after another in the same message group of a FIFO queue. Records on a standard queue can have
 * a message group id too, but have no order.
 */
const followsInGroup = (
  record: SqsLambdaRecord,
  other: SqsLambdaRecord
): boolean =>
  record.eventSourceARN?.endsWith('.fifo') &&
  record.attributes.MessageGroupId === other.attributes.MessageGroupId &&
  // Sequence numbers are too long for a number to hold exactly
  BigInt(record.attributes.SequenceNumber ?? 0) >
    BigInt(other.attributes.SequenceNumber ?? 0)

/**
 * Receives messages from an SQS event that's triggered a lambda function, and converts them into a TransportMessage
 * ready to be dispatched. A message that fails, or that a handler returns with `bus.returnMessage()`, is retried by
 * Lambda. The records that were handled aren't: Lambda deletes them, or the receiver does when the invocation fails.
 *
 * @example
 * const bus = Bus.configure()
 *   .withTransport(sqsTransport)
 *   .withReceiver(new BusSqsLambdaReceiver({ reportBatchItemFailures: true }))
 *   .build()
 *
 * export const handler: SQSHandler = event => bus.receive<SQSBatchResponse>(event)
 */
export class BusSqsLambdaReceiver implements Receiver<
  SQSEvent,
  TransportMessage<SqsLambdaRecord>,
  SQSBatchResponse | void
> {
  /**
   * @param configuration Options for how the outcome of a batch is reported back to Lambda
   */
  constructor(
    private readonly configuration: BusSqsLambdaReceiverConfiguration = {}
  ) {}

  async receive(
    receivedMessage: SQSEvent,
    messageSerializer: MessageSerializer
  ): Promise<TransportMessage<SqsLambdaRecord>[]> {
    // Read one at a time, so a record that can't be read doesn't stop the others being handled
    return receivedMessage.Records.map(record => {
      const failedAttempts = toFailedAttempts(
        record.attributes.ApproximateReceiveCount
      )
      try {
        const body = parseSnsEnvelope(record.body)
        return {
          id: record.messageId,
          domainMessage: messageSerializer.deserialize(body.Message),
          raw: toSqsLambdaRecord(record),
          attributes: fromMessageAttributeMap(body.MessageAttributes),
          failedAttempts
        }
      } catch (error) {
        return new UnreadableMessage(record, failedAttempts, error)
      }
    })
  }

  /**
   * Reports the records that failed back to Lambda once the whole batch has been handled. When that fails the
   * invocation, Lambda deletes nothing, so the records that were handled are deleted first. On a FIFO queue, those
   * that follow a failed record in its message group are kept, so they're handled again after it, in order, unless it
   * failed because it can't be read.
   *
   * @param failures The records that failed to be handled
   * @param batch The records that were handled, and a way to delete them
   * @returns An `SQSBatchResponse` of the failed records when `reportBatchItemFailures` is enabled
   * @throws the first failure's error when `reportBatchItemFailures` is disabled, so Lambda retries the records left
   */
  async toReceiveResult(
    failures: ReceivedMessageFailure<TransportMessage<SqsLambdaRecord>>[],
    batch: ReceivedBatch<TransportMessage<SqsLambdaRecord>>
  ): Promise<SQSBatchResponse | void> {
    if (!this.configuration.reportBatchItemFailures) {
      if (failures.length) {
        // An unreadable record is never handled, so keeping the ones after it would only repeat them until it's
        // dead-lettered
        const retried = failures.filter(
          ({ message }) => !(message instanceof UnreadableMessage)
        )
        await batch.deleteMessages(
          batch.handled.filter(
            message =>
              !retried.some(failure =>
                followsInGroup(message.raw, failure.message.raw)
              )
          )
        )
        throw failures[0].error
      }
      return
    }

    return {
      batchItemFailures: failures.map(({ message }) => ({
        itemIdentifier: message.raw.messageId
      }))
    }
  }
}
