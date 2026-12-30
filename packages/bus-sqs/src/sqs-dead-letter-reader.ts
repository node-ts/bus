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
  TransportDeadLetters,
  TransportReadDeadLettersOptions
} from '@node-ts/bus-core'
import { isQueueMissing } from './aws-error'
import {
  SqsDeadLetterHeldTooLong,
  SqsDeadLetterQueueUnsafe,
  SqsNotAnswering
} from './error'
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

/**
 * How long SQS has to answer. The SDK would wait for ever.
 */
const REQUEST_TIMEOUT_MS = 30_000

const REQUESTS_AT_ONCE = 10
const MESSAGES_PER_REQUEST = 10

/**
 * SQS spreads a queue over servers, and a poll can miss some. So the end is only reached once this many rounds of polls
 * found nothing new that was sent before the look began.
 */
const EMPTY_ROUNDS = 2

/**
 * The most messages of a queue that SQS lets be hidden at a time. Long polls then find nothing, without an error.
 */
const MAX_IN_FLIGHT = 120_000

/**
 * The attributes that say how many messages a queue has: those that can be received, those that are hidden and those
 * that have a delay
 */
const COUNTS = [
  'ApproximateNumberOfMessages',
  'ApproximateNumberOfMessagesNotVisible',
  'ApproximateNumberOfMessagesDelayed'
] as const

/**
 * What a queue was like when a look began. SQS counts approximately, and can be a minute behind.
 */
interface QueueState {
  /**
   * On the clock of SQS
   */
  time: number
  /**
   * How many messages it had, hidden ones too
   */
  count: number
}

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
export class SqsDeadLetterReader implements TransportDeadLetters {
  constructor(
    private readonly sqs: SQSClient,
    private readonly names: SqsResourceNames,
    private readonly getLogger: () => Logger
  ) {}

  async *read({
    onIncomplete
  }: TransportReadDeadLettersOptions): AsyncGenerator<TransportDeadLetter> {
    this.names.resolve(false)
    const start = await this.readState()
    /**
     * The last receipt of each message, by its id
     */
    const held = new Map<string, string>()
    const seen = new Set<string>()
    let seenFromStart = 0
    let firstReceivedAt: number | undefined
    try {
      let emptyRounds = 0
      let isLate = false
      while (emptyRounds < EMPTY_ROUNDS && !isLate) {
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
        // Others can keep arriving
        const fromStart = found.filter(
          ({ Attributes }) => Number(Attributes?.SentTimestamp) <= start.time
        )
        seenFromStart += fromStart.length
        emptyRounds = fromStart.length ? 0 : emptyRounds + 1
        for (const message of found) {
          yield this.toDeadLetter({
            message,
            receivedAt,
            letGo: () => held.delete(message.MessageId!)
          })
        }
        // SQS soon shows the first ones to others again
        firstReceivedAt ??= receivedAt
        isLate = performance.now() - firstReceivedAt > CHANGE_WITHIN_MS
      }
      if (
        isLate ||
        // Someone else may be looking, and hold the others
        seenFromStart < start.count ||
        held.size >= MAX_IN_FLIGHT - REQUESTS_AT_ONCE * MESSAGES_PER_REQUEST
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
      await inTime(async options => this.sqs.send(copy, options))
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
    const command = new DeleteMessageCommand({
      QueueUrl: this.names.deadLetterQueueUrl,
      ReceiptHandle: message.ReceiptHandle
    })
    await inTime(async options => this.sqs.send(command, options))
    letGo()
  }

  /**
   * Checks that looking can't move a dead letter or hide it for good, before any is received
   */
  private async readState(): Promise<QueueState> {
    const { deadLetterQueueUrl, deadLetterQueueName } = this.names
    if (deadLetterQueueName.endsWith('.fifo')) {
      throw new SqsDeadLetterQueueUnsafe(deadLetterQueueName, 'fifo')
    }
    const command = new GetQueueAttributesCommand({
      QueueUrl: deadLetterQueueUrl,
      AttributeNames: ['RedrivePolicy', ...COUNTS]
    })
    const readTime = withServerTime(command)
    let attributes: Partial<Record<string, string>>
    try {
      ;({ Attributes: attributes = {} } = await inTime(async options =>
        this.sqs.send(command, options)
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
    return {
      time: readTime(),
      count: COUNTS.reduce((sum, name) => sum + Number(attributes[name]), 0)
    }
  }

  /**
   * Makes a round of polls. If one fails, the others may still have received messages, which have to be put back.
   */
  private async receive(): Promise<{ messages: SQSMessage[]; error?: Error }> {
    const polls = await Promise.allSettled(
      Array.from({ length: REQUESTS_AT_ONCE }, async () =>
        inTime(async options =>
          this.sqs.send(
            new ReceiveMessageCommand({
              QueueUrl: this.names.deadLetterQueueUrl,
              MaxNumberOfMessages: MESSAGES_PER_REQUEST,
              VisibilityTimeout: HIDE_SECONDS,
              WaitTimeSeconds: 1,
              MessageAttributeNames: ['.*'],
              MessageSystemAttributeNames: [
                'DeadLetterQueueSourceArn',
                'SentTimestamp'
              ]
            }),
            options
          )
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
        inTime(async options =>
          this.sqs.send(
            new ChangeMessageVisibilityBatchCommand({
              QueueUrl: this.names.deadLetterQueueUrl,
              Entries: batch.map((ReceiptHandle, i) => ({
                Id: String(i),
                ReceiptHandle,
                VisibilityTimeout: 0
              }))
            }),
            options
          )
        )
    )
    const failure = results.find(
      result => result.status === 'rejected' || result.value.Failed?.length
    )
    if (failure) {
      this.getLogger().warn(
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
      movedFrom: source === undefined ? undefined : this.endpointOf(source),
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
 * Makes a request that fails if SQS takes too long to answer it
 */
const inTime = async <T>(
  request: (options: { abortSignal: AbortSignal }) => Promise<T>
): Promise<T> => {
  const abortSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  try {
    return await request({ abortSignal })
  } catch (error) {
    throw abortSignal.aborted ? new SqsNotAnswering(REQUEST_TIMEOUT_MS) : error
  }
}

/**
 * Has a request note the time on the clock of SQS, since that of this computer can be off
 * @returns gets the time once it was answered
 */
const withServerTime = (command: GetQueueAttributesCommand): (() => number) => {
  let time = NaN
  command.middlewareStack.add(
    next => async args => {
      const result = await next(args)
      const { headers } = result.response as { headers?: { date?: string } }
      // It has whole seconds, so this is the end of that one
      time = Date.parse(headers?.date ?? '') + 1_000
      return result
    },
    { step: 'deserialize', priority: 'low', name: 'serverTime' }
  )
  // Without it, nothing counts as new
  return () => (Number.isNaN(time) ? Infinity : time)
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
