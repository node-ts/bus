import { TransportMessage } from '@node-ts/bus-core'
import { Message, MessageAttributes } from '@node-ts/bus-messages'
import type { SQSRecord } from 'aws-lambda'
import { UnreadableSqsRecord } from './error'
import { SqsLambdaRecord } from './sqs-lambda-record'
import { toSqsLambdaRecord } from './to-sqs-lambda-record'

/**
 * Stands in for a record that can't be read, so the bus settles it with the rest of the batch. There's no message in
 * it, so reading `domainMessage` throws why. The bus does that before it runs middleware or handlers, and reports the
 * record to `toReceiveResult` as failed, without asking the recoverability policy, which needs a message.
 */
export class UnreadableMessage implements TransportMessage<SqsLambdaRecord> {
  readonly id: string
  readonly raw: SqsLambdaRecord
  readonly attributes: MessageAttributes = {
    attributes: {},
    stickyAttributes: {}
  }

  /**
   * @param record the record as Lambda delivered it
   * @param failedAttempts how many times it has been received before
   * @param cause what reading it threw
   */
  constructor(
    record: SQSRecord,
    readonly failedAttempts: number,
    private readonly cause: unknown
  ) {
    this.id = record.messageId
    this.raw = toSqsLambdaRecord(record)
  }

  /**
   * @throws UnreadableSqsRecord always, since the record has no message that can be read
   */
  get domainMessage(): Message {
    throw new UnreadableSqsRecord(this.id, this.cause)
  }
}
