import { TransportMessage } from '@node-ts/bus-core'
import type { SQSRecord } from 'aws-lambda'
import { UnreadableSqsRecord } from './error'
import { SqsLambdaRecord } from './sqs-lambda-record'
import { toSqsLambdaRecord } from './to-sqs-lambda-record'

/**
 * The `$name` that stands in for the message of a record that can't be read
 */
const UNREADABLE_RECORD_NAME = '@node-ts/bus-sqs-lambda/unreadable-record'

/**
 * Stands in for a record that can't be read. Its `readError` makes the bus report only this record as failed, without
 * running middleware, handlers or the recoverability policy. `domainMessage` is a placeholder rather than missing, so
 * a receiver that wraps or extends this one can read the `$name` of any message that failed.
 *
 * @param record the record as Lambda delivered it
 * @param failedAttempts how many times it has been received before
 * @param cause what reading it threw
 */
export const toUnreadableMessage = (
  record: SQSRecord,
  failedAttempts: number,
  cause: unknown
): TransportMessage<SqsLambdaRecord> => ({
  id: record.messageId,
  domainMessage: { $name: UNREADABLE_RECORD_NAME, $version: 0 },
  raw: toSqsLambdaRecord(record),
  attributes: { attributes: {}, stickyAttributes: {} },
  failedAttempts,
  readError: new UnreadableSqsRecord(record.messageId, cause)
})
