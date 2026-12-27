import {
  GetSubscriptionAttributesCommand,
  ListSubscriptionsCommand,
  ListSubscriptionsResponse,
  SNSClient,
  Subscription,
  UnsubscribeCommand
} from '@aws-sdk/client-sns'
import { parse } from '@aws-sdk/util-arn-parser'
import {
  Logger,
  ProvisionedResource,
  PruneResourcesMissing,
  PruningPlan,
  serializeError,
  TransportPruneOptions
} from '@node-ts/bus-core'
import { isAccessDenied, isTopicMissing } from './aws-error'
import { checkSubscription, SubscriptionCheck } from './check-subscription'
import { SqsResourceNames } from './sqs-resource-names'
import { SqsResources, SqsTopic } from './sqs-topology'
import { SqsTransportConfiguration } from './sqs-transport-configuration'
import {
  mapWithConcurrency,
  settleWithConcurrency,
  VERIFY_CONCURRENCY
} from './with-concurrency'

/**
 * The plan when there's nothing to prune
 */
export const emptyPruningPlan = (): PruningPlan => ({
  adapter: 'SqsTransport',
  resources: [],
  removed: [],
  failed: [],
  notFound: []
})

/**
 * The subscription attributes that `provision()` never sets, so a subscription with any of them was made or changed
 * by something other than the bus, and pruning leaves it
 */
const HAND_MADE_SUBSCRIPTION_ATTRIBUTES = [
  'FilterPolicy',
  'RedrivePolicy',
  'SubscriptionRoleArn'
]

/**
 * Why a subscription isn't shaped like those `provision()` makes, if it isn't. One whose attributes SNS left out of
 * its response can't be told to be the bus' own, so it isn't taken for one.
 */
const describeHandMadeSubscription = (
  attributes: Record<string, string> | undefined
): string | undefined => {
  if (!attributes) {
    return 'unknown attributes'
  }
  if (attributes.RawMessageDelivery?.toLowerCase() === 'true') {
    return 'RawMessageDelivery'
  }
  return HAND_MADE_SUBSCRIPTION_ATTRIBUTES.find(
    name => !!attributes[name]?.trim()
  )
}

/**
 * Removes the service queue's subscriptions to topics the bus no longer handles
 */
export class SqsSubscriptionPruner {
  constructor(
    private readonly sns: SNSClient,
    private readonly names: SqsResourceNames,
    private readonly configuration: SqsTransportConfiguration,
    private readonly logger: Logger
  ) {}

  /**
   * Finds the subscriptions of the service queue that `provision()` made and the bus no longer needs, and with `apply`
   * removes them. `SqsTransport.prune` documents what's left alone.
   * @param resources what the bus needs now
   * @throws PruneResourcesMissing if a subscription in `keep` is missing, or one the bus needs is and `allowMissing`
   * isn't set
   */
  async prune(
    { subscriptions, topics }: SqsResources,
    options: TransportPruneOptions
  ): Promise<PruningPlan> {
    const plan = emptyPruningPlan()
    const neededTopicArns = new Set(
      subscriptions.map(({ topicArn }) => topicArn)
    )
    const listed = await this.listQueueSubscriptions(this.names.queueArn)
    const ownLocations = this.ownTopicLocations(topics)
    await this.assertSubscribed(neededTopicArns, options, listed, ownLocations)
    const orphaned = this.withoutForeignTopics(
      listed.filter(
        ({ TopicArn }) =>
          !neededTopicArns.has(TopicArn!) &&
          !options.keep.some(name => isTopicNamed(TopicArn!, name))
      ),
      ownLocations
    )
    const pending = orphaned.filter(
      ({ SubscriptionArn }) => !SubscriptionArn?.startsWith('arn:')
    )
    if (pending.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue that aren't confirmed, since they can't be removed until they are",
        { topicArns: pending.map(({ TopicArn }) => TopicArn) }
      )
    }
    const approvedArns =
      options.only && toApprovedSubscriptionArns(options.only)
    const candidates = orphaned.filter(
      ({ SubscriptionArn }) =>
        SubscriptionArn?.startsWith('arn:') &&
        (!approvedArns || approvedArns.has(SubscriptionArn))
    )
    const removable = await this.withoutHandMadeSubscriptions(candidates)

    plan.resources = removable.map(
      ({ TopicArn, SubscriptionArn }): ProvisionedResource => ({
        type: 'sns-subscription',
        name: `${TopicArn} -> ${this.names.queueArn}`,
        properties: {
          topicArn: TopicArn!,
          protocol: 'sqs',
          endpoint: this.names.queueArn,
          subscriptionArn: SubscriptionArn!
        }
      })
    )
    if (options.only) {
      const foundArns = new Set(
        removable.map(({ SubscriptionArn }) => SubscriptionArn)
      )
      plan.notFound = options.only.filter(
        resource =>
          resource.type === 'sns-subscription' &&
          !foundArns.has(resource.properties?.subscriptionArn as string)
      )
      const unapproved = orphaned.length - pending.length - candidates.length
      if (unapproved) {
        this.logger.warn(
          "Leaving subscriptions the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
          { queueArn: this.names.queueArn, subscriptions: unapproved }
        )
      }
    }
    if (!options.apply || !plan.resources.length) {
      return plan
    }

    this.logger.info('Removing subscriptions the bus no longer needs', {
      queueArn: this.names.queueArn,
      subscriptions: removable.length
    })
    const results = await settleWithConcurrency(
      removable,
      VERIFY_CONCURRENCY,
      async ({ TopicArn, SubscriptionArn }) =>
        this.unsubscribe(TopicArn!, SubscriptionArn!)
    )
    results.forEach((result, index) => {
      const resource = plan.resources[index]
      if (result.status === 'fulfilled') {
        plan.removed.push(resource)
      } else {
        this.logger.error('Unsubscribing sqs queue from sns topic failed', {
          topicArn: resource.properties?.topicArn,
          error: serializeError(result.reason)
        })
        plan.failed.push({ resource, error: result.reason })
      }
    })
    return plan
  }

  /**
   * Checks the queue is subscribed to every topic to keep and, unless `allowMissing` is set, every topic the bus
   * needs, since otherwise the bus may be configured for another environment, whose live subscriptions would look
   * orphaned
   * @param listed the queue's subscriptions that `ListSubscriptions` returned
   * @param ownLocations the accounts and regions of the bus' own topics
   * @throws PruneResourcesMissing if any is missing
   */
  private async assertSubscribed(
    neededTopicArns: Set<string>,
    {
      keep,
      allowMissing
    }: Pick<TransportPruneOptions, 'keep' | 'allowMissing'>,
    listed: Subscription[],
    ownLocations: Set<string>
  ): Promise<void> {
    const describe = (topic: string, note = '') =>
      `SNS subscription ${topic} -> ${this.names.queueArn}${note}`
    const missing = keep
      .filter(
        name => !listed.some(({ TopicArn }) => isTopicNamed(TopicArn!, name))
      )
      .map(name => describe(name, ' (to keep)'))

    if (!allowMissing) {
      const listedArns = new Set(listed.map(({ TopicArn }) => TopicArn))
      const confirmedArns = new Set(
        listed
          .filter(({ SubscriptionArn }) => SubscriptionArn?.startsWith('arn:'))
          .map(({ TopicArn }) => TopicArn)
      )
      const notes = await mapWithConcurrency(
        [...neededTopicArns].filter(topicArn => !confirmedArns.has(topicArn)),
        VERIFY_CONCURRENCY,
        async topicArn => {
          if (listedArns.has(topicArn)) {
            return describe(topicArn, ' (not confirmed)')
          }
          const isOwnLocation = ownLocations.has(toTopicLocation(topicArn))
          switch (
            await this.checkUnlistedSubscription(topicArn, isOwnLocation)
          ) {
            case SubscriptionCheck.Exists:
              return undefined
            case SubscriptionCheck.Unknown:
              // The live subscription it may stand for is only sure to be left when it's outside the accounts and
              // regions that are pruned
              return isOwnLocation
                ? describe(topicArn, " (couldn't be checked)")
                : undefined
            default:
              return describe(topicArn)
          }
        }
      )
      missing.unshift(...notes.filter(note => note !== undefined))
    }
    if (missing.length) {
      throw new PruneResourcesMissing('SqsTransport', missing)
    }
  }

  /**
   * Checks a subscription that `ListSubscriptions` didn't return. It returns every subscription the account made in
   * the region, so one to a topic of the same account and region doesn't exist. One to another account's topic may
   * have been made by that account, so the topic is asked. A topic in another region can't be asked, since the SNS
   * client may not be in it.
   * @param isOwnLocation whether the topic is in an account and region of the bus' own topics. If it isn't, failing to
   * check it is logged as a warning.
   */
  private async checkUnlistedSubscription(
    topicArn: string,
    isOwnLocation: boolean
  ): Promise<SubscriptionCheck> {
    const { accountId, region } = parse(topicArn)
    const { awsAccountId, awsRegion } = this.configuration
    if (region !== awsRegion) {
      if (!isOwnLocation) {
        this.logger.warn(
          "Couldn't check the subscription to a topic in another region than the queue",
          { topicArn, queueArn: this.names.queueArn }
        )
      }
      return SubscriptionCheck.Unknown
    }
    if (accountId === awsAccountId) {
      return SubscriptionCheck.SubscriptionMissing
    }
    try {
      return await checkSubscription(
        this.sns,
        this.logger,
        topicArn,
        this.names.queueArn,
        !isOwnLocation
      )
    } catch (error) {
      if (isAccessDenied(error)) {
        return SubscriptionCheck.Unknown
      }
      throw error
    }
  }

  /**
   * The accounts and regions of the bus' own topics. When it has none, it's where they would be.
   */
  private ownTopicLocations(topics: SqsTopic[]): Set<string> {
    const topicArns = topics.length
      ? topics.map(({ topicArn }) => topicArn)
      : [this.names.topicArn('*')]
    return new Set(topicArns.map(toTopicLocation))
  }

  /**
   * Leaves out, with a warning, the subscriptions to topics outside the accounts and regions of the bus' own topics,
   * since the bus only makes one for a custom handler, and it's more likely to have been made by hand
   */
  private withoutForeignTopics(
    subscriptions: Subscription[],
    ownLocations: Set<string>
  ): Subscription[] {
    const isForeign = ({ TopicArn }: Subscription) =>
      !ownLocations.has(toTopicLocation(TopicArn!))
    const foreign = subscriptions.filter(isForeign)
    if (foreign.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue to topics outside the accounts and regions of the bus' own topics, since they may have been made by hand. Remove any that aren't needed by hand.",
        {
          queueArn: this.names.queueArn,
          topicArns: foreign.map(({ TopicArn }) => TopicArn)
        }
      )
    }
    return subscriptions.filter(subscription => !isForeign(subscription))
  }

  /**
   * Leaves out the subscriptions `provision()` wouldn't have made, such as one with raw message delivery or a filter
   * policy, with a warning, and those that were removed since they were listed
   */
  private async withoutHandMadeSubscriptions(
    subscriptions: Subscription[]
  ): Promise<Subscription[]> {
    const checks = await mapWithConcurrency(
      subscriptions,
      VERIFY_CONCURRENCY,
      async ({ SubscriptionArn }) => {
        try {
          const response = await this.sns.send(
            new GetSubscriptionAttributesCommand({
              SubscriptionArn
            })
          )
          return {
            exists: true,
            handMadeBy: describeHandMadeSubscription(response.Attributes)
          }
        } catch (error) {
          if (isTopicMissing(error)) {
            return { exists: false, handMadeBy: undefined }
          }
          throw error
        }
      }
    )
    const handMade = subscriptions
      .map((subscription, index) => ({
        topicArn: subscription.TopicArn,
        attribute: checks[index].handMadeBy
      }))
      .filter(({ attribute }) => !!attribute)
    if (handMade.length) {
      this.logger.warn(
        "Skipping subscriptions of the queue that the bus doesn't make, since they were set up by something else",
        { queueArn: this.names.queueArn, subscriptions: handMade }
      )
    }
    return subscriptions.filter(
      (_, index) => checks[index].exists && !checks[index].handMadeBy
    )
  }

  /**
   * Lists the SNS subscriptions whose endpoint is a queue, reading every page of `ListSubscriptions`
   */
  private async listQueueSubscriptions(
    queueArn: string
  ): Promise<Subscription[]> {
    const subscriptions: Subscription[] = []
    let nextToken: string | undefined = undefined
    do {
      const response: ListSubscriptionsResponse = await this.sns.send(
        new ListSubscriptionsCommand({ NextToken: nextToken })
      )
      subscriptions.push(
        ...(response.Subscriptions ?? []).filter(
          subscription =>
            subscription.Protocol === 'sqs' &&
            subscription.Endpoint === queueArn
        )
      )
      nextToken = response.NextToken
    } while (nextToken)
    return subscriptions
  }

  /**
   * Removes a subscription. One that's already gone is left as it is.
   */
  private async unsubscribe(
    topicArn: string,
    subscriptionArn: string
  ): Promise<void> {
    this.logger.info('Unsubscribing sqs queue from sns topic', {
      serviceQueueArn: this.names.queueArn,
      topicArn
    })
    try {
      await this.sns.send(
        new UnsubscribeCommand({ SubscriptionArn: subscriptionArn })
      )
    } catch (error) {
      if (!isTopicMissing(error)) {
        throw error
      }
    }
  }
}

/**
 * The region and account a topic is in
 */
const toTopicLocation = (topicArn: string): string => {
  const { accountId, region } = parse(topicArn)
  return `${region}:${accountId}`
}

/**
 * Whether a topic is the one named, by its ARN or its name
 */
const isTopicNamed = (topicArn: string, name: string): boolean =>
  topicArn === name || parse(topicArn).resource === name

/**
 * The subscription ARNs of the approved resources that are SNS subscriptions
 */
const toApprovedSubscriptionArns = (
  resources: ProvisionedResource[]
): Set<string> =>
  new Set(
    resources
      .filter(({ type }) => type === 'sns-subscription')
      .map(({ properties }) => properties?.subscriptionArn)
      .filter((arn): arn is string => typeof arn === 'string')
  )
