import { TransportConfiguration } from '@node-ts/bus-core'

/**
 * How the Google Cloud Pub/Sub transport names its topics and subscriptions, and holds messages. How it connects is up to
 * Google's client: pass one to the transport's constructor to use other credentials than the default ones.
 */
export interface GooglePubSubTransportConfiguration extends TransportConfiguration {
  /**
   * The name of the queue the service receives from. It's a topic with one subscription, both named `<queueName>.queue`, and
   * begins the name of the service's subscription to each message. One with characters other than letters, digits, `_` and `-`
   * has `-` for them and ends with a hash, so that no two queues become one, and one over 100 characters is shortened.
   * @example order-booking-service
   */
  queueName: string

  /**
   * The name of the queue that dead-lettered messages end up in: a topic with one subscription, both named
   * `<deadLetterQueueName>.dlq`. Every service that uses the same name shares it.
   * @default dead-letter
   */
  deadLetterQueueName?: string | undefined

  /**
   * The Google Cloud project that the topics and subscriptions are in
   * @default the project of the PubSub client, `PUBSUB_PROJECT_ID`, `GOOGLE_CLOUD_PROJECT`, or that of the credentials
   */
  projectId?: string | undefined

  /**
   * How long Pub/Sub holds a message for the service before it delivers it again, in seconds, from 10 to 600. The bus renews
   * it while the message is handled, so it mostly sets how soon a message is delivered again when its process has died.
   * `provision()` sets it on the subscriptions. With the emulator it can be as low as 1.
   * @default 30
   */
  ackDeadlineSeconds?: number | undefined

  /**
   * How long Pub/Sub keeps a message that isn't handled, in seconds, from 600 to 2,678,400 (31 days). It's then lost. A
   * retry starts it again. Dead letters are always kept for 31 days, the most Pub/Sub allows.
   * @default 604800 (7 days)
   */
  messageRetentionSeconds?: number | undefined

  /**
   * Maps a message name to the name of its topic, without its project. The default maps `@acme/orders/order-placed` to
   * `acme.orders.order-placed`, and adds a hash to a name that has to be changed in any other way. It can't return a name that
   * ends with `.queue` or `.dlq`. Messages that share a topic are all received by each service that handles one of them.
   * @param messageName the `$name` of the message
   * @returns the topic name, which every service that sends or handles the message must resolve the same way
   * @example
   * resolveTopicName: messageName => `production.${resolveTopicName(messageName)}`
   */
  resolveTopicName?: ((messageName: string) => string) | undefined
}
