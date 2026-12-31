import type { protos } from '@google-cloud/pubsub'
import {
  Logger,
  ProvisionedResource,
  PruneResourcesMissing,
  PruningPlan,
  serializeError,
  TransportPruneOptions
} from '@node-ts/bus-core'
import { GooglePubSubClients } from './google-pubsub-clients'
import { ADMINISTRATION_TIMEOUT_MS, LABELS } from './google-pubsub-provisioner'
import { PubSubResources, TRANSPORT_NAME } from './google-pubsub-topology'
import { hasCode, StatusCode } from './pubsub-error'
import { ResourceNames } from './resource-names'
import {
  ADMINISTRATION_CONCURRENCY,
  settleWithConcurrency
} from './with-concurrency'

type ISubscription = protos.google.pubsub.v1.ISubscription

const SUBSCRIPTION_TYPE = 'google-pubsub-subscription'

const PAGE_SIZE = 1_000

/**
 * Removes the service's subscriptions to messages it no longer handles
 */
export class GooglePubSubPruner {
  constructor(
    private readonly clients: GooglePubSubClients,
    private readonly names: ResourceNames,
    private readonly logger: Logger
  ) {}

  /**
   * Finds the subscriptions that `provision()` made for the service's queue and the bus no longer needs, and with `apply`
   * deletes them, with the messages in them. One without the bus' label was made by something else, and is left.
   * @param resources what the bus needs now
   * @throws PruneResourcesMissing if a subscription to a topic in `keep` is missing, or one the bus needs is and
   * `allowMissing` isn't set
   */
  async prune(
    { subscriptions }: PubSubResources,
    { apply, only, keep, allowMissing }: TransportPruneOptions
  ): Promise<PruningPlan> {
    const existing = await this.listOwnSubscriptions()
    const existingNames = new Set(existing.map(({ name }) => name))
    const kept = new Set(
      keep.map(topic =>
        this.names.subscriptionTo(this.names.externalTopicOf(topic))
      )
    )
    const needed = subscriptions.map(({ name }) => name)
    const missing = [
      ...(allowMissing ? [] : needed),
      ...[...kept].filter(name => !needed.includes(name) || allowMissing)
    ].filter(name => !existingNames.has(name))
    if (missing.length) {
      throw new PruneResourcesMissing(
        TRANSPORT_NAME,
        missing.map(
          name =>
            `Pub/Sub subscription ${name}${kept.has(name) ? ' (to keep)' : ''}`
        )
      )
    }

    const orphaned = existing.filter(
      ({ name }) => !needed.includes(name!) && !kept.has(name!)
    )
    const removable = orphaned.filter(isMadeByBus)
    if (removable.length < orphaned.length) {
      this.logger.warn(
        "Skipping subscriptions that are named like the service's own, since they don't have the label the bus gives them",
        {
          label: LABELS,
          subscriptions: orphaned
            .filter(subscription => !isMadeByBus(subscription))
            .map(({ name }) => name)
        }
      )
    }
    const approved = only && new Set(only.map(({ name }) => name))
    const resources = removable
      .filter(({ name }) => !approved || approved.has(name!))
      .map(({ name, topic }): ProvisionedResource => ({
        type: SUBSCRIPTION_TYPE,
        name: name!,
        properties: { topic: topic ?? '' }
      }))
    const plan: PruningPlan = {
      adapter: TRANSPORT_NAME,
      resources,
      removed: [],
      failed: [],
      notFound: (only ?? []).filter(
        ({ type, name }) =>
          type === SUBSCRIPTION_TYPE &&
          !resources.some(resource => resource.name === name)
      )
    }
    if (approved && resources.length < removable.length) {
      this.logger.warn(
        "Leaving subscriptions the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
        { subscriptions: removable.length - resources.length }
      )
    }
    if (apply) {
      await this.delete(plan)
    }
    return plan
  }

  private async delete(plan: PruningPlan): Promise<void> {
    const results = await settleWithConcurrency(
      plan.resources,
      ADMINISTRATION_CONCURRENCY,
      async ({ name }) => {
        this.logger.info('Deleting a Pub/Sub subscription', {
          subscription: name
        })
        try {
          await this.clients.request(
            'delete a subscription',
            ADMINISTRATION_TIMEOUT_MS,
            async options =>
              this.clients.subscriber.deleteSubscription(
                { subscription: name },
                options
              )
          )
        } catch (error) {
          // Something else may have deleted it since
          if (!hasCode(error, StatusCode.NotFound)) {
            throw error
          }
        }
      }
    )
    results.forEach((result, index) => {
      const resource = plan.resources[index]
      if (result.status === 'fulfilled') {
        plan.removed.push(resource)
        return
      }
      this.logger.error('Deleting a Pub/Sub subscription failed', {
        subscription: resource.name,
        error: serializeError(result.reason)
      })
      plan.failed.push({ resource, error: result.reason })
    })
  }

  /**
   * Lists the subscriptions in the project whose name begins as those of the service's queue do. Pub/Sub can't look for them.
   */
  private async listOwnSubscriptions(): Promise<ISubscription[]> {
    const own: ISubscription[] = []
    let pageToken: string | null | undefined
    do {
      const [subscriptions, , response] = await this.clients.request(
        'list subscriptions',
        ADMINISTRATION_TIMEOUT_MS,
        async options =>
          this.clients.subscriber.listSubscriptions(
            {
              project: this.names.project,
              pageSize: PAGE_SIZE,
              ...(pageToken ? { pageToken } : {})
            },
            { ...options, autoPaginate: false }
          )
      )
      own.push(
        ...subscriptions.filter(({ name }) =>
          name?.startsWith(this.names.subscriptionPrefix)
        )
      )
      pageToken = response?.nextPageToken
    } while (pageToken)
    return own
  }
}

const isMadeByBus = ({ labels }: ISubscription): boolean =>
  Object.entries(LABELS).every(([name, value]) => labels?.[name] === value)
