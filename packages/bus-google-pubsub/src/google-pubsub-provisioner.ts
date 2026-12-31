import type { protos } from '@google-cloud/pubsub'
import {
  Logger,
  Milliseconds,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { GooglePubSubTopicCheckRefused, SubscriptionNotUsable } from './error'
import { GooglePubSubClients, RequestOptions } from './google-pubsub-clients'
import {
  PlannedSubscription,
  PubSubResources,
  TRANSPORT_NAME
} from './google-pubsub-topology'
import {
  explainError,
  explainIfDenied,
  hasCode,
  StatusCode
} from './pubsub-error'
import {
  ADMINISTRATION_CONCURRENCY,
  mapWithConcurrency
} from './with-concurrency'

type ISubscription = protos.google.pubsub.v1.ISubscription

/**
 * How long each topic or subscription may take, which leaves time to wait for the project's quota of requests a minute
 */
export const ADMINISTRATION_TIMEOUT_MS: Milliseconds = 60_000

/**
 * Tells what the bus made from what others did, for `prune()`
 */
export const LABELS = { 'created-by': 'bus' }

const DEPLOY_ROLE = 'roles/pubsub.editor'

/**
 * Finds why a subscription can't be used for what the transport needs, in a setting that can't be changed
 */
const findFault = (
  existing: ISubscription,
  topic: string
): string | undefined => {
  if (existing.topic !== topic) {
    // Pub/Sub gives `_deleted-topic_` once the topic is gone, even if there's another with its name
    return `it's attached to ${existing.topic} rather than ${topic}`
  }
  if (existing.filter) {
    return 'it has a filter'
  }
  if (existing.detached) {
    return "it's detached from its topic"
  }
  return existing.pushConfig?.pushEndpoint ||
    existing.bigqueryConfig?.table ||
    existing.cloudStorageConfig?.bucket ||
    existing.bigtableConfig?.table
    ? 'it delivers its messages somewhere else, rather than letting them be pulled'
    : undefined
}

/**
 * Works out which settings of a subscription aren't as the transport needs them
 * @returns the new values, with the names that Pub/Sub's update takes them by
 */
const findChanges = (
  existing: ISubscription,
  wanted: ISubscription
): { subscription: ISubscription; paths: string[] } => {
  const subscription: ISubscription = { name: wanted.name }
  const paths: string[] = []
  const change = <TKey extends keyof ISubscription>(
    key: TKey,
    path: string,
    isSame: boolean
  ) => {
    if (!isSame) {
      subscription[key] = wanted[key]
      paths.push(path)
    }
  }
  change(
    'ackDeadlineSeconds',
    'ack_deadline_seconds',
    existing.ackDeadlineSeconds === wanted.ackDeadlineSeconds
  )
  change(
    'messageRetentionDuration',
    'message_retention_duration',
    Number(existing.messageRetentionDuration?.seconds) ===
      Number(wanted.messageRetentionDuration?.seconds)
  )
  change(
    'expirationPolicy',
    'expiration_policy',
    !!existing.expirationPolicy && !existing.expirationPolicy.ttl
  )
  change(
    'deadLetterPolicy',
    'dead_letter_policy',
    existing.deadLetterPolicy?.deadLetterTopic ===
      wanted.deadLetterPolicy?.deadLetterTopic &&
      existing.deadLetterPolicy?.maxDeliveryAttempts ===
        wanted.deadLetterPolicy?.maxDeliveryAttempts
  )
  change(
    'enableExactlyOnceDelivery',
    'enable_exactly_once_delivery',
    !!existing.enableExactlyOnceDelivery === !!wanted.enableExactlyOnceDelivery
  )
  return { subscription, paths }
}

/**
 * Creates the topics and subscriptions the bus needs, and checks that they exist
 */
export class GooglePubSubProvisioner {
  /**
   * Topics that are known to exist, so that an auto-provisioned send doesn't create them again
   */
  private readonly knownTopics = new Set<string>()

  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly logger: Logger
  ) {}

  /**
   * Creates what's missing, and updates the settings of subscriptions that differ
   * @throws SubscriptionNotUsable if one has a setting that can't be changed
   */
  async provision({
    messageTopics,
    queues,
    subscriptions
  }: PubSubResources): Promise<void> {
    this.logger.info('Provisioning Pub/Sub resources', {
      topics: messageTopics.length + queues.length,
      subscriptions: queues.length + subscriptions.length
    })
    await mapWithConcurrency(
      [...queues.map(({ topic }) => topic), ...messageTopics],
      ADMINISTRATION_CONCURRENCY,
      async topic => this.createTopicOnce(topic)
    )
    // The dead letter queue first, so that nothing can be moved to it before it keeps messages
    for (const queue of queues) {
      await this.createOrUpdateSubscription(queue)
    }
    await mapWithConcurrency(
      subscriptions,
      ADMINISTRATION_CONCURRENCY,
      async subscription => this.createOrUpdateSubscription(subscription)
    )
  }

  /**
   * Creates a topic, unless it's known to exist
   */
  async createTopicOnce(
    topic: string,
    timeoutMs = ADMINISTRATION_TIMEOUT_MS
  ): Promise<void> {
    if (this.knownTopics.has(topic)) {
      return
    }
    this.logger.debug("Creating Pub/Sub topic if it doesn't exist", { topic })
    try {
      await this.administer(
        'create a topic',
        topic,
        async options =>
          this.clients.publisher.createTopic(
            { name: topic, labels: LABELS },
            options
          ),
        timeoutMs
      )
    } catch (error) {
      if (!hasCode(error, StatusCode.AlreadyExists)) {
        throw error
      }
    }
    this.knownTopics.add(topic)
  }

  /**
   * Checks that everything the bus receives through exists and can be used, with read-only requests
   * @returns the shortest time that Pub/Sub holds a message for the service, in seconds
   * @throws ResourcesNotProvisioned naming everything that's missing
   */
  async check({ queues, subscriptions }: PubSubResources): Promise<number> {
    const planned = [...queues, ...subscriptions]
    const checks = await mapWithConcurrency(
      planned,
      ADMINISTRATION_CONCURRENCY,
      async subscription => this.checkSubscription(subscription)
    )
    const missing = checks.flatMap(({ problem }) => (problem ? [problem] : []))
    if (missing.length) {
      throw new ResourcesNotProvisioned(TRANSPORT_NAME, missing)
    }
    // Not that of the dead letter queue, which nothing is received from
    return Math.min(
      ...checks.slice(1).map(({ ackDeadlineSeconds }) => ackDeadlineSeconds)
    )
  }

  /**
   * Finds which topics don't exist
   * @returns a description of each
   * @throws GooglePubSubTopicCheckRefused naming each topic that the service isn't allowed to look at
   */
  async findMissingTopics(topics: string[]): Promise<string[]> {
    const missing: string[] = []
    const refused: string[] = []
    let refusal: unknown
    await mapWithConcurrency(
      topics,
      ADMINISTRATION_CONCURRENCY,
      async topic => {
        try {
          await this.clients.administrationRequest(
            'look at a topic',
            ADMINISTRATION_TIMEOUT_MS,
            async options => this.clients.publisher.getTopic({ topic }, options)
          )
        } catch (error) {
          if (hasCode(error, StatusCode.NotFound)) {
            missing.push(topic)
          } else if (hasCode(error, StatusCode.PermissionDenied)) {
            refused.push(topic)
            refusal = error
          } else {
            throw error
          }
        }
      }
    )
    if (refused.length) {
      throw new GooglePubSubTopicCheckRefused(refused.sort(), missing.sort(), {
        cause: refusal
      })
    }
    return missing.sort().map(topic => `Pub/Sub topic ${topic}`)
  }

  private async checkSubscription({
    name,
    topic,
    settings
  }: PlannedSubscription): Promise<{
    problem?: string
    ackDeadlineSeconds: number
  }> {
    const description = `Pub/Sub subscription ${name}`
    let existing: ISubscription
    try {
      ;[existing] = await this.clients.administrationRequest(
        'look at a subscription',
        ADMINISTRATION_TIMEOUT_MS,
        async options =>
          this.clients.subscriber.getSubscription(
            { subscription: name },
            options
          )
      )
    } catch (error) {
      if (hasCode(error, StatusCode.NotFound)) {
        return { problem: description, ackDeadlineSeconds: Infinity }
      }
      throw explainIfDenied(error, 'roles/pubsub.viewer', name)
    }
    const wantedTopic = settings.deadLetterPolicy?.deadLetterTopic
    const deadLetterTopic =
      existing.deadLetterPolicy?.deadLetterTopic || undefined
    const fault =
      findFault(existing, topic) ??
      (deadLetterTopic === wantedTopic
        ? undefined
        : wantedTopic
          ? `it doesn't dead-letter to ${wantedTopic}`
          : `it dead-letters to ${deadLetterTopic}`)
    return {
      ackDeadlineSeconds: existing.ackDeadlineSeconds ?? Infinity,
      ...(fault ? { problem: `${description} (${fault})` } : {})
    }
  }

  private async createOrUpdateSubscription({
    name,
    topic,
    settings,
    isExternal
  }: PlannedSubscription): Promise<void> {
    const wanted: ISubscription = {
      name,
      topic,
      ackDeadlineSeconds: settings.ackDeadlineSeconds,
      messageRetentionDuration: { seconds: settings.retentionSeconds },
      // Without a time, it never expires. By default it does once it's unused for 31 days.
      expirationPolicy: {},
      deadLetterPolicy: settings.deadLetterPolicy ?? null,
      enableExactlyOnceDelivery: settings.exactlyOnce,
      labels: LABELS
    }
    this.logger.debug("Creating Pub/Sub subscription if it doesn't exist", {
      subscription: name,
      topic
    })
    try {
      await this.administer('create a subscription', name, async options =>
        this.clients.subscriber.createSubscription(wanted, options)
      )
      return
    } catch (error) {
      if (isExternal && hasCode(error, StatusCode.NotFound)) {
        throw new ResourcesNotProvisioned(
          TRANSPORT_NAME,
          [`Pub/Sub topic ${topic}, which is managed outside the bus`],
          undefined,
          { cause: error }
        )
      }
      if (!hasCode(error, StatusCode.AlreadyExists)) {
        throw error
      }
    }
    const [existing] = await this.administer(
      'look at a subscription',
      name,
      async options =>
        this.clients.subscriber.getSubscription({ subscription: name }, options)
    )
    const fault = findFault(existing, topic)
    if (fault) {
      throw new SubscriptionNotUsable(name, fault)
    }
    const { subscription, paths } = findChanges(existing, wanted)
    if (paths.length) {
      this.logger.info('Updating Pub/Sub subscription', {
        subscription: name,
        settings: paths
      })
      await this.administer('update a subscription', name, async options =>
        this.clients.subscriber.updateSubscription(
          { subscription, updateMask: { paths } },
          options
        )
      )
    }
  }

  private async administer<T>(
    operation: string,
    resource: string,
    request: (options: RequestOptions) => Promise<T>,
    timeoutMs = ADMINISTRATION_TIMEOUT_MS
  ): Promise<T> {
    try {
      return await this.clients.administrationRequest(
        operation,
        timeoutMs,
        request
      )
    } catch (error) {
      throw hasCode(error, StatusCode.PermissionDenied)
        ? explainError(
            error,
            `Provisioning ${resource} needs credentials with ${DEPLOY_ROLE}, which a service shouldn't have`
          )
        : error
    }
  }
}
