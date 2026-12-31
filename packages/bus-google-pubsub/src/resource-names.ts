import { createHash } from 'node:crypto'
import { GooglePubSubTopicNameInvalid } from './error'

/**
 * The most characters the name of a topic or subscription can have
 */
const MAX_NAME_LENGTH = 255

/**
 * The most characters of a queue's name, which leaves most of a subscription's name to its topic
 */
const MAX_QUEUE_NAME_LENGTH = 100

/**
 * How many hex characters of a hash are appended to a name that isn't the whole of what it stands for
 */
const HASH_LENGTH = 8

const QUEUE_SUFFIX = '.queue'
const DEAD_LETTER_SUFFIX = '.dlq'

const TOPIC_NAME = /^(?!goog)[a-zA-Z][\w.~+%-]{2,254}$/
const TOPIC_PATH = /^projects\/([^/]+)\/topics\/([^/]+)$/

/**
 * The topic of a queue, in any project, and nothing else. Its queue has no dot, so no message's topic matches.
 */
const QUEUE_ADDRESS =
  /^projects\/[a-z0-9][a-z0-9.:-]{0,99}\/topics\/(?!goog)[a-zA-Z][\w-]{0,99}\.queue$/

const hashOf = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, HASH_LENGTH)

/**
 * Replaces the end of a name that's too long with a hash of all of it
 */
const shorten = (name: string, maxLength: number): string =>
  name.length <= maxLength
    ? name
    : `${name.slice(0, maxLength - HASH_LENGTH - 1)}-${hashOf(name)}`

/**
 * Leaves out what a name can't have, and the dots, which separate the parts of the transport's own names
 */
const clean = (name: string): string => {
  const cleaned = name.replace(/^@/, '').replace(/[^a-zA-Z0-9_-]/g, '-')
  // Pub/Sub wants 3 characters, that begin with a letter, and has kept the names that begin with goog to itself
  return /^(?!goog)[a-zA-Z].{2}/.test(cleaned) ? cleaned : `x-${cleaned}`
}

/**
 * Resolves the name of the topic a message is sent to: its `$name` without a leading `@`, with `-` for each character
 * other than a letter, digit, `_` or `-`. It begins with `x-` if it otherwise began with something Pub/Sub refuses, and
 * one over 255 characters is shortened and ends with a hash.
 * @param messageName the `$name` of the message
 * @returns the name of the topic, without its project
 * @example
 * resolveTopicName('@node-ts/bus-test/test-command') // 'node-ts-bus-test-test-command'
 */
export const resolveTopicName = (messageName: string): string =>
  shorten(clean(messageName), MAX_NAME_LENGTH)

/**
 * Whether an address is the topic of a queue
 */
export const isQueueAddress = (address: unknown): address is string =>
  typeof address === 'string' && QUEUE_ADDRESS.test(address)

/**
 * The names of the topics and subscriptions of a service. Each is a whole path, such as `projects/shop/topics/orders`.
 */
export class ResourceNames {
  private readonly queue: string
  private readonly deadLetterQueue: string

  /**
   * @param queueName the service's queue, as it was configured
   * @param deadLetterQueueName the dead letter queue, as it was configured
   * @param resolveName maps the `$name` of a message to the name of its topic
   * @param getProjectId gets the project, which is only known once it's connected if the credentials say what it is
   */
  constructor(
    queueName: string,
    deadLetterQueueName: string,
    private readonly resolveName: (messageName: string) => string,
    private readonly getProjectId: () => string
  ) {
    this.queue = shorten(clean(queueName), MAX_QUEUE_NAME_LENGTH)
    this.deadLetterQueue = shorten(
      clean(deadLetterQueueName),
      MAX_QUEUE_NAME_LENGTH
    )
  }

  get project(): string {
    return `projects/${this.getProjectId()}`
  }

  get queueTopic(): string {
    return this.topicPath(`${this.queue}${QUEUE_SUFFIX}`)
  }

  get queueSubscription(): string {
    return this.subscriptionPath(`${this.queue}${QUEUE_SUFFIX}`)
  }

  get deadLetterTopic(): string {
    return this.topicPath(`${this.deadLetterQueue}${DEAD_LETTER_SUFFIX}`)
  }

  get deadLetterSubscription(): string {
    return this.subscriptionPath(`${this.deadLetterQueue}${DEAD_LETTER_SUFFIX}`)
  }

  /**
   * What the path of each of the service's subscriptions to a message starts with, and that of no other service's
   */
  get subscriptionPrefix(): string {
    return this.subscriptionPath(`${this.queue}.from.`)
  }

  /**
   * Gets the topic a message is sent to
   * @throws GooglePubSubTopicNameInvalid if the application's own function returns a name that can't be used
   */
  topicOf(messageName: string): string {
    const name = this.resolveName(messageName)
    if (
      !TOPIC_NAME.test(name) ||
      name.endsWith(QUEUE_SUFFIX) ||
      name.endsWith(DEAD_LETTER_SUFFIX)
    ) {
      throw new GooglePubSubTopicNameInvalid(messageName, name)
    }
    return this.topicPath(name)
  }

  /**
   * Gets the topic a custom handler receives from, which can be given by its name or its path
   */
  externalTopicOf(topicIdentifier: string): string {
    return TOPIC_PATH.test(topicIdentifier)
      ? topicIdentifier
      : this.topicPath(topicIdentifier)
  }

  /**
   * Gets the service's subscription to a topic. It ends with a hash if the topic's name isn't enough to tell it from that of
   * another.
   */
  subscriptionTo(topic: string): string {
    const [, project, name] = TOPIC_PATH.exec(topic)!
    const cleaned = clean(name)
    const isWhole = project === this.getProjectId() && cleaned === name
    return `${this.project}/subscriptions/${shorten(
      `${this.queue}.from.${isWhole ? name : `${cleaned}-${hashOf(topic)}`}`,
      MAX_NAME_LENGTH
    )}`
  }

  /**
   * Gets the queue that a subscription belongs to, as its name was cleaned
   * @param subscriptionName the name of the subscription, without its project
   * @returns the queue, or `undefined` if the transport makes no subscription with such a name
   */
  static queueOf(subscriptionName: string): string | undefined {
    return /^([\w-]+)\.(?:queue$|from\.)/.exec(subscriptionName)?.[1]
  }

  /**
   * Whether a queue is the service's own
   * @param queue the queue, as its name was cleaned
   */
  isOwnQueue(queue: string): boolean {
    return queue === this.queue
  }

  private topicPath(name: string): string {
    return `${this.project}/topics/${name}`
  }

  private subscriptionPath(name: string): string {
    return `${this.project}/subscriptions/${name}`
  }
}
