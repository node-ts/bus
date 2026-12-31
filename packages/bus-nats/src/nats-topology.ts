import {
  ProvisionedResource,
  ProvisioningPlan,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import { NatsNames } from './nats-names'

/**
 * A stream the transport needs
 */
export interface NatsStreamDefinition {
  name: string
  subjects: string[]
  /**
   * Which messages it keeps: those a consumer hasn't acked, those that nothing has acked, or all
   */
  retention: 'interest' | 'workqueue' | 'limits'
  /**
   * Whether it holds back messages until they're due
   */
  allowsSchedules: boolean
  holds: string
}

/**
 * Stands for the stream of a custom handler's topic in the permissions, since a dry run can't look it up
 */
const ANY_STREAM = '*'

/**
 * What the queue receives, by the stream it's in
 */
export type HandledMessages = Pick<
  TransportProvisionOptions,
  'handledMessageNames' | 'topicIdentifiers'
>

/**
 * The streams of a prefix and a queue, what's subscribed to them, and the permissions to use them. It only works these out.
 */
export class NatsTopology {
  readonly messages: NatsStreamDefinition
  readonly queue: NatsStreamDefinition
  readonly deadLetters: NatsStreamDefinition

  /**
   * @param names the names of the queue's streams and subjects
   * @param inboxPrefix the subjects that the transport's connection gets answers on
   */
  constructor(
    private readonly names: NatsNames,
    private readonly inboxPrefix: string
  ) {
    this.messages = {
      name: names.messagesStream,
      subjects: [names.anyMessageSubject],
      retention: 'interest',
      allowsSchedules: false,
      holds:
        'sent and published messages, until each subscribed service has handled them'
    }
    this.queue = {
      name: names.queueStream,
      subjects: [names.queueSubject, names.anyRetrySubject],
      retention: 'workqueue',
      allowsSchedules: true,
      holds: "the queue's replies, retries and replayed dead letters"
    }
    this.deadLetters = {
      name: names.deadLetterStream,
      subjects: [names.anyDeadLetterSubject],
      retention: 'limits',
      allowsSchedules: false,
      holds: 'the dead letters of every service'
    }
  }

  /**
   * The subjects of the messages that the bus handles
   */
  handledSubjects({ handledMessageNames }: HandledMessages): string[] {
    return [
      ...new Set(
        handledMessageNames.map(name => this.names.messageSubject(name))
      )
    ]
  }

  /**
   * What `provision()` creates, and what the service may do at runtime
   */
  plan(options: TransportProvisionOptions): ProvisioningPlan {
    const { sendOnly } = options
    return {
      adapter: 'NatsTransport',
      resources: [
        ...[
          this.messages,
          ...(sendOnly ? [] : [this.queue, this.deadLetters])
        ].map(({ name, subjects, retention, holds }): ProvisionedResource => ({
          type: 'nats-stream',
          name,
          properties: { subjects, retention, holds }
        })),
        ...(sendOnly ? [] : this.subscriptions(options))
      ],
      runtimePermissions: {
        format: 'nats-permissions',
        document: this.permissions(options)
      }
    }
  }

  private subscriptions(
    options: TransportProvisionOptions
  ): ProvisionedResource[] {
    const { names } = this
    return [
      toSubscription(names.queueSubject, names.consumer, names.queueStream),
      ...this.handledSubjects(options).map(subject =>
        toSubscription(subject, names.consumer, names.messagesStream)
      ),
      ...[...new Set(options.topicIdentifiers)].map(topic =>
        toSubscription(topic, names.topicConsumer)
      )
    ]
  }

  private permissions({
    sendOnly,
    sendsAnyMessage,
    ...options
  }: TransportProvisionOptions) {
    const { names } = this
    const consumers = sendOnly
      ? []
      : [
          [names.queueStream, names.consumer],
          ...(options.handledMessageNames.length
            ? [[names.messagesStream, names.consumer]]
            : []),
          ...(options.topicIdentifiers.length
            ? [[ANY_STREAM, names.topicConsumer]]
            : [])
        ].map(([stream, consumer]) => `${stream}.${consumer}`)
    return {
      publish: {
        allow: [
          ...(sendsAnyMessage
            ? [names.anyMessageSubject]
            : [
                ...new Set(
                  options.messageNames.map(name => names.messageSubject(name))
                )
              ]),
          names.anyQueueSubject,
          ...(sendOnly ? [] : [names.anyRetrySubject, names.deadLetterSubject]),
          '$JS.API.STREAM.NAMES',
          ...consumers.flatMap(consumer => [
            `$JS.API.CONSUMER.INFO.${consumer}`,
            `$JS.API.CONSUMER.MSG.NEXT.${consumer}`,
            `$JS.ACK.${consumer}.>`,
            // The subjects of NATS 2.16, which begin with the domain and the account
            `$JS.ACK.*.*.${consumer}.>`
          ])
        ]
      },
      subscribe: { allow: [`${this.inboxPrefix}.>`] }
    }
  }
}

/**
 * Describes one subject that a consumer receives
 * @param stream the consumer's stream, which isn't known in a dry run for the topic of a custom handler
 */
export const toSubscription = (
  subject: string,
  consumer: string,
  stream?: string
): ProvisionedResource => ({
  type: 'nats-subscription',
  name: `${subject} -> ${consumer}`,
  properties: { subject, consumer, ...(stream && { stream }) }
})
