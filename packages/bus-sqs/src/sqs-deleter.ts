import {
  DeleteMessageBatchCommand,
  DeleteMessageCommand,
  DeleteMessageCommandInput,
  SQSClient
} from '@aws-sdk/client-sqs'
import { AbortableRequests } from './abortable-requests'
import { isRefused } from './aws-error'
import { isFifo } from './queue-resolvers'
import { RequestBatcher } from './request-batcher'

/**
 * With this many requests waiting for an answer, others are deleted together. Fewer would save more requests, but workers
 * then wait so long for their deletes that a busy bus handles fewer messages: 4 cost 3% at a concurrency of 50, and 8 nothing.
 */
const MAX_IN_FLIGHT = 8

/**
 * How long SQS has to answer a batch before its messages are deleted by themselves. The AWS SDK has no limit, and up to 10
 * workers wait for one request.
 */
const BATCH_TIMEOUT_MS = 5_000

/**
 * Deletes messages from the service queue, together when a bus has many to delete
 */
export class SqsDeleter {
  private readonly batcher = new RequestBatcher<DeleteMessageCommandInput>({
    sendOne: async message => this.sqs.send(new DeleteMessageCommand(message)),
    sendBatch: async messages => {
      const result = await this.sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: messages[0].QueueUrl,
          Entries: messages.map(({ ReceiptHandle }, i) => ({
            Id: String(i),
            ReceiptHandle
          }))
        }),
        { abortSignal: AbortSignal.timeout(BATCH_TIMEOUT_MS) }
      )
      return (result.Failed ?? []).map(({ Id }) => Number(Id))
    },
    maxInFlight: MAX_IN_FLIGHT,
    // Deleting a message twice does no harm
    canSendAgain: error =>
      isRefused(error) || (error as Error).name === 'AbortError'
  })

  /**
   * @param sqs the client to delete with
   * @param pendingRequests is told of deletes that haven't been sent yet
   */
  constructor(
    private readonly sqs: SQSClient,
    private readonly pendingRequests: AbortableRequests
  ) {}

  /**
   * Deletes a message
   * @param message its queue and receipt handle. The queue is always the same one.
   * @returns once SQS has confirmed it
   * @throws the error of SQS for this message
   */
  async delete(message: DeleteMessageCommandInput): Promise<void> {
    if (isFifo(message.QueueUrl!)) {
      await this.sqs.send(new DeleteMessageCommand(message))
      return
    }
    await this.pendingRequests.track(this.batcher.add(message))
  }
}
