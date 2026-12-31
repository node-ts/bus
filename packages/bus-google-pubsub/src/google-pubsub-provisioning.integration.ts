import {
  BusInstance,
  handlerFor,
  Logger,
  PruneResourcesMissing,
  ResourcesNotProvisioned
} from '@node-ts/bus-core'
import { defineCommand, defineEvent } from '@node-ts/bus-messages'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { It, Mock, Times } from 'typemoq'
import { GooglePubSubSettingInvalid, SubscriptionNotUsable } from './error'
import { GooglePubSubTransport } from './google-pubsub-transport'
import { GooglePubSubTransportConfiguration } from './google-pubsub-transport-configuration'
import {
  configureBus,
  createEmulatorClient,
  createProjectId,
  deleteAll
} from './test'

jest.setTimeout(30_000)

const projectId = createProjectId()
const pubsub = createEmulatorClient(projectId)

const ChargeCard = defineCommand('@shop/charge-card')<object>()
const OrderPlaced = defineEvent('@shop/order-placed')<object>()

const topicPath = (name: string) => `projects/${projectId}/topics/${name}`
const subscriptionPath = (name: string) =>
  `projects/${projectId}/subscriptions/${name}`

const createTransport = (
  configuration: Partial<GooglePubSubTransportConfiguration> = {}
) =>
  new GooglePubSubTransport(
    { queueName: 'billing', projectId, ...configuration },
    pubsub
  )

const createBus = (
  transport: GooglePubSubTransport,
  logger?: Logger
): BusInstance =>
  configureBus(transport, logger)
    .withHandler(handlerFor(ChargeCard, () => undefined))
    .withHandler(handlerFor(OrderPlaced, () => undefined))
    .build()

const listNames = async () => {
  const [topics] = await pubsub.getTopics()
  const [subscriptions] = await pubsub.getSubscriptions()
  return [...topics, ...subscriptions].map(({ name }) => name).sort()
}

const settingsOf = async (name: string) => {
  const [metadata] = await pubsub.subscription(name).getMetadata()
  return metadata
}

describe('GooglePubSubTransport', () => {
  let bus: BusInstance

  afterEach(async () => {
    await bus?.dispose()
    await deleteAll(pubsub)
  })

  afterAll(async () => {
    await pubsub.close()
  })

  describe('when it is provisioned', () => {
    it('should create the topics and subscriptions of its plan', async () => {
      bus = createBus(createTransport())
      const [plan] = await bus.provision()
      expect(plan).toMatchObject({ adapter: 'GooglePubSubTransport' })
      expect(await listNames()).toEqual(
        plan.resources.map(({ name }) => name).sort()
      )
      expect(await listNames()).toEqual(
        [
          topicPath('billing.queue'),
          topicPath('dead-letter.dlq'),
          topicPath('shop.charge-card'),
          topicPath('shop.order-placed'),
          subscriptionPath('billing.queue'),
          subscriptionPath('billing.from.shop.charge-card'),
          subscriptionPath('billing.from.shop.order-placed'),
          subscriptionPath('dead-letter.dlq')
        ].sort()
      )
    })

    it('should list the roles the service and Google need', async () => {
      bus = createBus(createTransport())
      const [{ runtimePermissions }] = await bus.provision({ dryRun: true })
      const own = [
        'billing.queue',
        'billing.from.shop.charge-card',
        'billing.from.shop.order-placed'
      ].map(subscriptionPath)
      const member =
        'serviceAccount:service-PROJECT_NUMBER@gcp-sa-pubsub.iam.gserviceaccount.com'
      const bind = (role: string, resources: string[], extra = {}) =>
        resources.map(resource => ({ role, resource, ...extra }))
      expect(runtimePermissions).toEqual({
        format: 'gcp-iam',
        document: {
          bindings: expect.arrayContaining([
            ...bind('roles/pubsub.publisher', [
              topicPath('dead-letter.dlq'),
              topicPath('billing.queue'),
              topicPath('shop.charge-card')
            ]),
            ...bind('roles/pubsub.subscriber', own),
            ...bind('roles/pubsub.viewer', [
              ...own,
              subscriptionPath('dead-letter.dlq')
            ]),
            ...bind('roles/pubsub.publisher', [topicPath('dead-letter.dlq')], {
              member
            }),
            ...bind('roles/pubsub.subscriber', own, { member })
          ])
        }
      })
    })

    it('should create nothing in a dry run', async () => {
      bus = createBus(createTransport())
      await bus.provision({ dryRun: true })
      expect(await listNames()).toEqual([])
    })

    it('should warn of messages that resolveTopicName gives the same topic', async () => {
      const logger = Mock.ofType<Logger>()
      bus = createBus(
        createTransport({ resolveTopicName: () => 'everything' }),
        logger.object
      )
      await bus.provision()
      logger.verify(
        x =>
          x.warn(
            It.is(message => message.includes('the same topic')),
            It.isObjectWith({
              topic: topicPath('everything'),
              messages: ['@shop/charge-card', '@shop/order-placed']
            })
          ),
        Times.atLeastOnce()
      )
    })

    it('should update the settings of a subscription that differ, and keep its messages', async () => {
      await createBus(createTransport()).provision()
      bus = createBus(
        createTransport({
          ackDeadlineSeconds: 45,
          messageRetentionSeconds: 1_200,
          deadLetterQueueName: 'other'
        })
      )
      await bus.provision()
      expect(await settingsOf('billing.from.shop.charge-card')).toMatchObject({
        ackDeadlineSeconds: 45,
        messageRetentionDuration: { seconds: '1200' },
        deadLetterPolicy: {
          deadLetterTopic: topicPath('other.dlq'),
          maxDeliveryAttempts: 100
        }
      })
    })

    it.each([
      [
        'is attached to another topic',
        async () => {
          await pubsub.createTopic('another')
          await pubsub
            .topic('another')
            .createSubscription('billing.from.shop.charge-card')
        }
      ],
      [
        'has a filter',
        async () => {
          await pubsub.createTopic('shop.charge-card')
          await pubsub
            .topic('shop.charge-card')
            .createSubscription('billing.from.shop.charge-card', {
              filter: 'attributes:a'
            })
        }
      ],
      [
        'pushes its messages',
        async () => {
          await pubsub.createTopic('shop.charge-card')
          await pubsub
            .topic('shop.charge-card')
            .createSubscription('billing.from.shop.charge-card', {
              pushConfig: { pushEndpoint: 'http://localhost:9/push' }
            })
        }
      ]
    ])(
      'should refuse a subscription that %s',
      async (_, createSubscription) => {
        await createSubscription()
        bus = createBus(createTransport())
        await expect(bus.provision()).rejects.toBeInstanceOf(
          SubscriptionNotUsable
        )
      }
    )
  })

  describe('when it is initialized', () => {
    it('should name everything that is missing', async () => {
      await createBus(createTransport()).provision()
      await pubsub.subscription('billing.from.shop.order-placed').delete()
      await pubsub.subscription('dead-letter.dlq').delete()
      bus = createBus(createTransport())
      const error = await bus.initialize().catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ResourcesNotProvisioned)
      expect((error as Error).message).toContain(
        'billing.from.shop.order-placed'
      )
      expect((error as Error).message).toContain('dead-letter.dlq')
      expect((error as Error).message).not.toContain('billing.queue')
    })

    it('should refuse a subscription whose topic was deleted and made again', async () => {
      await createBus(createTransport()).provision()
      await pubsub.topic('shop.charge-card').delete()
      await pubsub.createTopic('shop.charge-card')
      bus = createBus(createTransport())
      await expect(bus.initialize()).rejects.toThrow('_deleted-topic_')
    })

    it('should renew messages for as long as the subscription holds them', async () => {
      await createBus(createTransport({ ackDeadlineSeconds: 12 })).provision()
      const transport = createTransport({ ackDeadlineSeconds: 60 })
      bus = createBus(transport)
      await bus.initialize()
      expect(transport.leaseMs).toEqual(12_000)
    })
  })

  describe('when it is pruned', () => {
    const provisionWithOldHandler = async () => {
      await createBus(createTransport()).provision()
      bus = configureBus(createTransport())
        .withHandler(handlerFor(ChargeCard, () => undefined))
        .build()
    }
    const orphan = {
      type: 'google-pubsub-subscription',
      name: subscriptionPath('billing.from.shop.order-placed')
    }

    it('should list the subscriptions it no longer needs, and delete them with apply', async () => {
      await provisionWithOldHandler()
      const [listed] = await bus.prune()
      expect(listed.resources).toMatchObject([orphan])
      expect(await listNames()).toContain(orphan.name)

      const [applied] = await bus.prune({ apply: true })
      expect(applied.removed).toMatchObject([orphan])
      expect(await listNames()).not.toContain(orphan.name)
      expect(await listNames()).toContain(
        subscriptionPath('billing.from.shop.charge-card')
      )
    })

    it('should leave a subscription without its label, and say so', async () => {
      await createBus(createTransport()).provision()
      await pubsub
        .topic('shop.order-placed')
        .createSubscription('billing.from.by-hand')
      const logger = Mock.ofType<Logger>()
      bus = createBus(createTransport(), logger.object)
      const [plan] = await bus.prune({ apply: true })
      expect(plan.resources).toEqual([])
      expect(await listNames()).toContain(
        subscriptionPath('billing.from.by-hand')
      )
      logger.verify(
        l =>
          l.warn(
            It.is(text => text.includes('label')),
            It.isAny()
          ),
        Times.once()
      )
    })

    it('should refuse when a subscription it needs is missing', async () => {
      await provisionWithOldHandler()
      await pubsub.subscription('billing.from.shop.charge-card').delete()
      await expect(bus.prune({ apply: true })).rejects.toBeInstanceOf(
        PruneResourcesMissing
      )
      expect(await listNames()).toContain(orphan.name)
    })
  })

  describe('when a setting is out of range', () => {
    it.each([
      { ackDeadlineSeconds: 0 },
      { ackDeadlineSeconds: 601 },
      { ackDeadlineSeconds: 1.5 },
      { messageRetentionSeconds: 599 },
      { messageRetentionSeconds: 2_678_401 }
    ])('should refuse %j', configuration => {
      expect(() => createTransport(configuration)).toThrow(
        GooglePubSubSettingInvalid
      )
    })
  })

  describe('when there are no credentials', () => {
    /**
     * Runs a service that can't see this machine's own credentials, nor its gcloud
     * @returns the class of the error that `initialize()` rejected with, and the process' exit code
     */
    const runService = async (env: NodeJS.ProcessEnv) => {
      const service = fork(
        join(__dirname, 'test/service-without-credentials.mts'),
        {
          env: {
            NODE_OPTIONS: process.env.NODE_OPTIONS,
            HOME: '/nonexistent',
            PATH: '/nonexistent',
            // Otherwise Google's client looks for the machine it would be hosted on
            METADATA_SERVER_DETECTION: 'none',
            ...env
          }
        }
      )
      const exited = once(service, 'exit')
      const [errorName] = await once(service, 'message')
      return [errorName, (await exited)[0]]
    }

    it.each([
      [
        'there are none',
        { PROJECT_ID: 'shop' },
        'GooglePubSubCredentialsMissing'
      ],
      [
        "their file can't be read",
        {
          PROJECT_ID: 'shop',
          GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/key.json'
        },
        'GooglePubSubCredentialsMissing'
      ],
      [
        'nothing says what the project is either',
        {},
        'GooglePubSubProjectMissing'
      ]
    ])('should only reject initialize() when %s', async (_, env, errorName) => {
      await expect(runService(env)).resolves.toEqual([errorName, 0])
    })
  })
})
