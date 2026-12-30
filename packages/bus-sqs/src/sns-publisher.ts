import {
  PublishBatchCommand,
  PublishBatchCommandOutput,
  PublishCommand,
  PublishCommandInput,
  SNSClient
} from '@aws-sdk/client-sns'
import { AbortableRequests } from './abortable-requests'
import { isFifo } from './queue-resolvers'
import { RequestBatcher } from './request-batcher'

/**
 * Publishes messages to SNS. Those sent to a topic in the same turn of the event loop go in one request. Nothing waits for
 * others, since a message that's sent by itself mustn't take longer.
 */
export class SnsPublisher {
  private readonly batchers = new Map<
    string,
    RequestBatcher<PublishCommandInput>
  >()

  /**
   * @param sns the client to publish with
   * @param pendingRequests is told of messages that haven't been sent yet
   * @param maxBytes the most bytes a topic accepts, which goes for all the messages of a request together
   */
  constructor(
    private readonly sns: SNSClient,
    private readonly pendingRequests: AbortableRequests,
    private readonly maxBytes: number
  ) {}

  /**
   * Publishes a message
   * @param message the message, with its `TopicArn`
   * @param size how many bytes it is, attributes included
   * @throws the error of SNS for this message
   */
  async publish(message: PublishCommandInput, size: number): Promise<void> {
    const topicArn = message.TopicArn!
    if (isFifo(topicArn)) {
      await this.sns.send(new PublishCommand(message))
      return
    }
    let batcher = this.batchers.get(topicArn)
    if (!batcher) {
      batcher = this.createBatcher(topicArn)
      this.batchers.set(topicArn, batcher)
    }
    await this.pendingRequests.track(batcher.add(message, size))
  }

  private createBatcher(topicArn: string): RequestBatcher<PublishCommandInput> {
    return new RequestBatcher({
      sendOne: async message => this.sns.send(new PublishCommand(message)),
      sendBatch: async messages => {
        // Undefined from a mock that only knows PublishCommand
        const result = (await this.sns.send(
          new PublishBatchCommand({
            TopicArn: topicArn,
            PublishBatchRequestEntries: messages.map(
              ({ Subject, Message, MessageAttributes }, i) => ({
                Id: String(i),
                Subject,
                Message,
                MessageAttributes
              })
            )
          })
        )) as PublishBatchCommandOutput | undefined
        return (result?.Successful ?? []).map(({ Id }) => Number(Id))
      },
      maxBytes: this.maxBytes
    })
  }
}
