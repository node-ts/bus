import { createHash } from 'node:crypto'
import {
  GooglePubSubTopicIdentifierInvalid,
  GooglePubSubTopicNameInvalid
} from './error'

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
 * The usual name of a message in a package or namespace, such as `@acme/orders/order-placed`
 */
const SCOPED_NAME = /^@[\w-]+(?:\/[\w-]+)+$/

/**
 * The topic of a queue, in any project, and nothing else. Its queue has no dot, so no message's topic matches.
 */
const QUEUE_ADDRESS =
  /^projects\/[a-z0-9][a-z0-9.:-]{0,99}\/topics\/(?!goog)[a-zA-Z][\w-]{0,99}\.queue$/

const hashOf = (text: string): string =>
  createHash('sha256').update(text).digest('hex').slice(0, HASH_LENGTH)

/**
 * Replaces the end of a name that's too long with a hash of what it stands for
 */
const shorten = (
  name: string,
  original: string,
  maxLength = MAX_NAME_LENGTH
): string =>
  name.length <= maxLength
    ? name
    : `${name.slice(0, maxLength - HASH_LENGTH - 1)}-${hashOf(original)}`

/**
 * Whether a name can be used as it is: Pub/Sub wants 3 characters that begin with a letter, and keeps names that begin with goog
 * to itself
 */
const isUsable = (name: string): boolean =>
  TOPIC_NAME.test(name) &&
  !name.endsWith(QUEUE_SUFFIX) &&
  !name.endsWith(DEAD_LETTER_SUFFIX)

/**
 * Leaves out what a name can't have, and the dots, which separate the parts of the transport's own names. A name that this
 * changes gets a hash, since another may look the same without what's left out, as `orders.eu` and `orders-eu` do.
 */
const clean = (name: string): string => {
  const cleaned = name.replace(/^@/, '').replace(/[^a-zA-Z0-9_-]/g, '-')
  if (cleaned === name && isUsable(name)) {
    return name
  }
  return `${/^(?!goog)[a-zA-Z]/.test(cleaned) ? '' : 'x-'}${cleaned}-${hashOf(name)}`
}

/**
 * Resolves the name of the topic a message is sent to. `@acme/orders/order-placed` is sent to `acme.orders.order-placed`, and
 * a `$name` of only letters, digits, `_` and `-` to a topic of the same name. Any other has `-` for the characters that a topic
 * can't have, and ends with a hash, so that no two messages share a topic. So does one over 255 characters, which is shortened.
 * @param messageName the `$name` of the message
 * @returns the name of the topic, without its project
 * @example
 * resolveTopicName('@node-ts/bus-test/test-command') // 'node-ts.bus-test.test-command'
 */
export const resolveTopicName = (messageName: string): string => {
  const scoped = messageName.slice(1).replaceAll('/', '.')
  return shorten(
    SCOPED_NAME.test(messageName) && isUsable(scoped)
      ? scoped
      : clean(messageName),
    messageName
  )
}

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
   * The messages of each topic, as far as they were asked for
   */
  private readonly messagesOf = new Map<string, Set<string>>()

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
    this.queue = shorten(clean(queueName), queueName, MAX_QUEUE_NAME_LENGTH)
    this.deadLetterQueue = shorten(
      clean(deadLetterQueueName),
      deadLetterQueueName,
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
    if (!isUsable(name)) {
      throw new GooglePubSubTopicNameInvalid(messageName, name)
    }
    const messageNames = this.messagesOf.get(name) ?? new Set()
    this.messagesOf.set(name, messageNames.add(messageName))
    return this.topicPath(name)
  }

  /**
   * Finds the topics that the application's own function has given to several messages
   */
  sharedTopics(): { topic: string; messageNames: string[] }[] {
    return [...this.messagesOf]
      .filter(([, messageNames]) => messageNames.size > 1)
      .map(([name, messageNames]) => ({
        topic: this.topicPath(name),
        messageNames: [...messageNames].sort()
      }))
  }

  /**
   * Gets the topic a custom handler receives from, which can be given by its name or its path
   * @throws GooglePubSubTopicIdentifierInvalid if it's neither
   */
  externalTopicOf(topicIdentifier: string): string {
    const [, project, name = topicIdentifier] =
      TOPIC_PATH.exec(topicIdentifier) ?? []
    if (!TOPIC_NAME.test(name)) {
      throw new GooglePubSubTopicIdentifierInvalid(topicIdentifier)
    }
    return project ? topicIdentifier : this.topicPath(name)
  }

  /**
   * Gets the service's subscription to a topic. It ends with a hash if the topic is in another project, where one can have the
   * same name.
   */
  subscriptionTo(topic: string): string {
    const [, project, name] = TOPIC_PATH.exec(topic)!
    const isOwn = project === this.getProjectId()
    return `${this.project}/subscriptions/${shorten(
      `${this.queue}.from.${isOwn ? name : `${name}-${hashOf(topic)}`}`,
      `${this.queue}.from.${topic}`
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
