/**
 * Thrown when listing, replaying or removing the dead letters of a queue where looking at a message could move it or hide
 * others. Nothing was taken from the queue.
 */
export class SqsDeadLetterQueueUnsafe extends Error {
  readonly help: string

  /**
   * @param queueName the dead letter queue
   * @param reason `redrive-policy` if it has a dead letter queue of its own, which looking would move messages to, or `fifo`
   * if it's a FIFO queue, where holding a message hides the rest of its group
   */
  constructor(
    readonly queueName: string,
    readonly reason: 'redrive-policy' | 'fifo'
  ) {
    super(
      reason === 'fifo'
        ? `SqsTransport can't look at the dead letters in ${queueName}, since it's a FIFO queue. Looking at a message hides the others of its group.`
        : `SqsTransport can't look at the dead letters in ${queueName}, since it has a redrive policy of its own. Looking at a message counts as receiving it, which would move it on.`
    )
    this.help = `Use a dead-letter queue redrive in the AWS console, or \`aws sqs start-message-move-task\`.${
      reason === 'redrive-policy'
        ? ` Or remove the RedrivePolicy of ${queueName}.`
        : ''
    } See https://node-ts.github.io/bus/guide/dead-letters#amazon-sqs`

    Object.setPrototypeOf(this, new.target.prototype)
  }
}
