import {
  ListSubscriptionsByTopicCommand,
  ListSubscriptionsByTopicResponse,
  SNSClient
} from '@aws-sdk/client-sns'
import { Logger, serializeError } from '@node-ts/bus-core'
import { isAccessDenied, isTopicMissing } from './aws-error'

/**
 * What checking a subscription found
 */
export enum SubscriptionCheck {
  Exists = 'exists',
  TopicMissing = 'topic-missing',
  SubscriptionMissing = 'subscription-missing',
  /**
   * The transport isn't allowed to read the topic's subscriptions, such as a topic in another account
   */
  Unknown = 'unknown'
}

/**
 * Checks a queue is subscribed to a topic, reading every page of `ListSubscriptionsByTopic`
 * @param external whether the topic is managed outside the bus, so a refusal to read it is only logged
 */
export const checkSubscription = async (
  sns: SNSClient,
  logger: Logger,
  topicArn: string,
  queueArn: string,
  external: boolean
): Promise<SubscriptionCheck> => {
  let nextToken: string | undefined = undefined
  try {
    do {
      const response: ListSubscriptionsByTopicResponse = await sns.send(
        new ListSubscriptionsByTopicCommand({
          TopicArn: topicArn,
          NextToken: nextToken
        })
      )
      const isSubscribed = !!response.Subscriptions?.some(
        subscription =>
          subscription.Protocol === 'sqs' && subscription.Endpoint === queueArn
      )
      if (isSubscribed) {
        return SubscriptionCheck.Exists
      }
      nextToken = response.NextToken
    } while (nextToken)
    return SubscriptionCheck.SubscriptionMissing
  } catch (error) {
    if (isTopicMissing(error)) {
      return SubscriptionCheck.TopicMissing
    }
    if (external && isAccessDenied(error)) {
      logger.warn(
        "Couldn't check the subscription to a topic managed outside the bus, since reading its subscriptions isn't allowed",
        { topicArn, queueArn, error: serializeError(error) }
      )
      return SubscriptionCheck.Unknown
    }
    throw error
  }
}
