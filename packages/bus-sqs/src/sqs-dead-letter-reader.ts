import {
  ChangeMessageVisibilityBatchCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
  Message as SQSMessage
} from '@aws-sdk/client-sqs'
import { parse } from '@aws-sdk/util-arn-parser'
import {
  EndpointNotFound,
  FAILURE_HEADER,
  Logger,
  ResourcesNotProvisioned,
  serializeError,
  TransportDeadLetter,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { isQueueMissing } from './aws-error'
import { SqsDeadLetterHeldTooLong, SqsDeadLetterQueueUnsafe } from './error'
import {
  fromMessageAttributeMap,
  parseSnsEnvelope
} from './sqs-message-attributes'
import { SqsResourceNames } from './sqs-resource-names'
import { settleWithConcurrency } from './with-concurrency'

/**
 * How long a dead letter is hidden from others while it's looked at
 */
const HIDE_SECONDS = 300

/**
 * How long after it was received a dead letter may still be changed. After `HIDE_SECONDS`, its receipt may no longer
 * delete it, so a replay could repeat it.
 */
const CHANGE_WITHIN_MS = 240_000

const REQUESTS_AT_ONCE = 10
const MESSAGES_PER_REQUEST = 10

/**
 * SQS spreads a queue over servers, and a poll can miss some. So the end is only reached once this many rounds of polls
 * found nothing new.
 */
const EMPTY_ROUNDS = 2

/**
 * The most messages of a queue that SQS lets be hidden at a time. Long polls then find nothing, without an error.
 */
const MAX_IN_FLIGHT = 120_000

/**
 * A dead letter that's hidden from others until it's changed or put back
 */
interface HeldDeadLetter {
  message: SQSMessage
  receivedAt: number
  /**
   * Forgets it once it's deleted, so it isn't put back
   */
  letGo: () => void
}

/**
 * Reads, replays and removes dead letters. SQS can't show a message without hiding it from others, so it receives them
 * all, and makes those it didn't change visible again.
 */
export class SqsDeadLetterReader {
  constructor(
    private readonly sqs: SQSClient,
    private readonly names: SqsResourceNames,
    private readonly logger: Logger
  ) {}

  async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    await this.assertSafe(onIncomplete)
    /**
     * The last receipt of each message, by its id
     */
    const held = new Map<string, string>()
    const seen = new Set<string>()
    try {
      let emptyRounds = 0
      while (emptyRounds < EMPTY_ROUNDS) {
        const receivedAt = performance.now()
        const { messages, error } = await this.receive()
        messages.forEach(({ MessageId, ReceiptHandle }) =>
          held.set(MessageId!, ReceiptHandle!)
        )
        if (error) {
          throw error
        }
        const found = messages.filter(({ MessageId }) => {
          const isNew = !seen.has(MessageId!)
          seen.add(MessageId!)
          return isNew
        })
        emptyRounds = found.length ? 0 : emptyRounds + 1
        for (const message of found) {
          yield this.toDeadLetter({
            message,
            receivedAt,
            letGo: () => held.delete(message.MessageId!)
          })
        }
      }
      if (
        held.size >=
        MAX_IN_FLIGHT - REQUESTS_AT_ONCE * MESSAGES_PER_REQUEST
      ) {
        onIncomplete?.()
      }
    } finally {
      await this.release([...held.values()])
    }
  }

  /**
   * Copies a dead letter to the service queue, then deletes it
   */
  async replay(deadLetter: TransportDeadLetter): Promise<boolean> {
    const { message } = this.assertStillHeld(deadLetter)
    const attributes = { ...message.MessageAttributes }
    delete attributes[FAILURE_HEADER]
    const copy = new SendMessageCommand({
      QueueUrl: this.names.queueUrl,
      MessageBody: message.Body,
      MessageAttributes: attributes
    })
    sendOnce(copy)
    try {
      await this.sqs.send(copy)
    } catch (error) {
      if (isQueueMissing(error)) {
        throw new EndpointNotFound('SqsTransport', error)
      }
      throw markIfRefused(error)
    }
    // From here on, any error leaves it in both queues
    await this.delete(deadLetter)
    return true
  }

  async remove(deadLetter: TransportDeadLetter): Promise<boolean> {
    this.assertStillHeld(deadLetter)
    try {
      await this.delete(deadLetter)
    } catch (error) {
      throw markIfRefused(error)
    }
    return true
  }

  private async delete({ raw }: TransportDeadLetter): Promise<void> {
    const { message, letGo } = raw as HeldDeadLetter
    await this.sqs.send(
      new DeleteMessageCommand({
        QueueUrl: this.names.deadLetterQueueUrl,
        ReceiptHandle: message.ReceiptHandle
      })
    )
    letGo()
  }

  /**
   * Checks that looking can't move a dead letter or hide it for good, before any is received
   */
  private async assertSafe(onIncomplete?: () => void): Promise<void> {
    const { deadLetterQueueUrl, deadLetterQueueName } = this.names
    if (deadLetterQueueName.endsWith('.fifo')) {
      throw new SqsDeadLetterQueueUnsafe(deadLetterQueueName, 'fifo')
    }
    let attributes: Partial<Record<string, string>>
    try {
      ;({ Attributes: attributes = {} } = await this.sqs.send(
        new GetQueueAttributesCommand({
          QueueUrl: deadLetterQueueUrl,
          AttributeNames: [
            'RedrivePolicy',
            'ApproximateNumberOfMessagesNotVisible',
            'ApproximateNumberOfMessagesDelayed'
          ]
        })
      ))
    } catch (error) {
      throw isQueueMissing(error)
        ? new ResourcesNotProvisioned('SqsTransport', [
            `SQS queue ${deadLetterQueueName}`
          ])
        : error
    }
    if (attributes.RedrivePolicy) {
      throw new SqsDeadLetterQueueUnsafe(deadLetterQueueName, 'redrive-policy')
    }
    if (
      Number(attributes.ApproximateNumberOfMessagesNotVisible) ||
      Number(attributes.ApproximateNumberOfMessagesDelayed)
    ) {
      onIncomplete?.()
    }
  }

  /**
   * Makes a round of polls. If one fails, the others may still have received messages, which have to be put back.
   */
  private async receive(): Promise<{ messages: SQSMessage[]; error?: Error }> {
    const polls = await Promise.allSettled(
      Array.from({ length: REQUESTS_AT_ONCE }, async () =>
        this.sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: this.names.deadLetterQueueUrl,
            MaxNumberOfMessages: MESSAGES_PER_REQUEST,
            VisibilityTimeout: HIDE_SECONDS,
            WaitTimeSeconds: 1,
            MessageAttributeNames: ['.*'],
            MessageSystemAttributeNames: ['DeadLetterQueueSourceArn']
          })
        )
      )
    )
    return {
      messages: polls.flatMap(poll =>
        poll.status === 'fulfilled' ? (poll.value.Messages ?? []) : []
      ),
      error: polls.flatMap(poll =>
        poll.status === 'rejected' ? [poll.reason as Error] : []
      )[0]
    }
  }

  /**
   * Makes messages visible to others again. If that fails, SQS does it once `HIDE_SECONDS` have passed.
   */
  private async release(receipts: string[]): Promise<void> {
    const batches = Array.from(
      { length: Math.ceil(receipts.length / MESSAGES_PER_REQUEST) },
      (_, i) =>
        receipts.slice(i * MESSAGES_PER_REQUEST, (i + 1) * MESSAGES_PER_REQUEST)
    )
    const results = await settleWithConcurrency(
      batches,
      REQUESTS_AT_ONCE,
      async batch =>
        this.sqs.send(
          new ChangeMessageVisibilityBatchCommand({
            QueueUrl: this.names.deadLetterQueueUrl,
            Entries: batch.map((ReceiptHandle, i) => ({
              Id: String(i),
              ReceiptHandle,
              VisibilityTimeout: 0
            }))
          })
        )
    )
    const failure = results.find(
      result => result.status === 'rejected' || result.value.Failed?.length
    )
    if (failure) {
      this.logger.warn(
        'Could not make every dead letter that was looked at visible again. SQS does it within 5 minutes.',
        failure.status === 'rejected'
          ? { error: serializeError(failure.reason) }
          : { code: failure.value.Failed?.[0]?.Code }
      )
    }
  }

  private assertStillHeld({ raw }: TransportDeadLetter): HeldDeadLetter {
    const held = raw as HeldDeadLetter
    if (performance.now() - held.receivedAt > CHANGE_WITHIN_MS) {
      throw new SqsDeadLetterHeldTooLong(held.message.MessageId!)
    }
    return held
  }

  private toDeadLetter(raw: HeldDeadLetter): TransportDeadLetter {
    const { MessageId, MessageAttributes, Attributes, Body } = raw.message
    const source = Attributes?.DeadLetterQueueSourceArn
    return {
      id: MessageId!,
      movedFrom:
        source === undefined
          ? undefined
          : { endpoint: this.endpointOf(source), isCertain: true },
      failureHeader: MessageAttributes?.[FAILURE_HEADER]?.StringValue,
      ...readEnvelope(Body),
      raw
    }
  }

  /**
   * Names the service of a queue. Another account or region can have a queue with this service's name, which is then given
   * by its whole ARN.
   */
  private endpointOf(sourceArn: string): string {
    const { resource } = parse(sourceArn)
    return resource === this.names.queueName &&
      sourceArn !== this.names.queueArn
      ? sourceArn
      : resource
  }
}

const readEnvelope = (
  body: string | undefined
): Pick<TransportDeadLetter, 'messageId' | 'body'> => {
  try {
    const { Message, MessageAttributes } = parseSnsEnvelope(body)
    return {
      messageId: fromMessageAttributeMap(MessageAttributes).messageId,
      body: Message
    }
  } catch {
    return { messageId: undefined, body: undefined }
  }
}

/**
 * Whether SQS answered that it didn't do what was asked. Without an answer, or with an error of its own, it may have.
 */
const isRefusal = (error: unknown): boolean => {
  const status = (
    error as { $metadata?: { httpStatusCode?: number } } | undefined
  )?.$metadata?.httpStatusCode
  return status !== undefined && status >= 400 && status < 500
}

/**
 * Tells the bus that a dead letter is as it was, if SQS says so
 */
const markIfRefused = (error: unknown): unknown =>
  isRefusal(error)
    ? Object.assign(error as Error, { isDeadLetterUnchanged: true })
    : error

/**
 * Keeps the SDK from sending a message again after its answer was lost. SQS may have taken it, and the service would get it
 * twice without anybody being told. The SDK still sends one again that SQS refused, such as when it's throttled.
 */
const sendOnce = (command: SendMessageCommand): void => {
  let lostAnswer: { error: unknown } | undefined
  command.middlewareStack.add(
    next => async args => {
      if (lostAnswer) {
        throw lostAnswer.error
      }
      try {
        return await next(args)
      } catch (error) {
        if (!isRefusal(error)) {
          lostAnswer = { error }
        }
        throw error
      }
    },
    // After the SDK's own, which tries again
    { step: 'finalizeRequest', priority: 'low', name: 'sendOnce' }
  )
}
