import { ConsumerInfo, StreamConfig } from '@nats-io/jetstream'
import {
  Logger,
  Milliseconds,
  ProvisioningPlan,
  ResourcesNotProvisioned,
  sleep,
  TransportInitializationOptions,
  TransportProvisionOptions
} from '@node-ts/bus-core'
import {
  NatsConsumerNotUsable,
  NatsPermissionDenied,
  NatsReplicasNotAvailable,
  NatsStreamLimitsInactiveThreshold,
  NatsStreamNotUsable
} from './error'
import {
  isApiError,
  isNotFound,
  NatsTransportConnection
} from './nats-connection'
import { covers, NatsNames } from './nats-names'
import { NatsConsumerName } from './nats-receiver'
import { ackWaitOf, describeConsumer } from './nats-subscription'
import {
  HandledMessages,
  NatsStreamDefinition,
  NatsTopology
} from './nats-topology'

/**
 * Marks the streams and consumers that the transport created
 */
const CREATED_BY = { 'created-by': 'bus' }

const CLUSTER_NO_PEERS = 10005
const STREAM_EXISTS = 10058
const STREAM_SUBJECTS_OVERLAP = 10065
const REPLICAS_NOT_SUPPORTED = 10074
const CONSUMER_NAME_IN_USE = 10013
const CONSUMER_EXISTS = 10148

const DEFAULT_REPLICAS = 3

/**
 * How many requests for messages a consumer can have at once. An instance makes up to as many as its concurrency, and the
 * default of 512 is for all instances of the service together. It can't be changed later.
 */
const MAX_WAITING = 10_000

/**
 * How long to wait before a consumer that was changed is read again, since another process may have changed it at the same
 * time from what it was before
 */
const RECHECK_AFTER_MS: Milliseconds = 200

/**
 * How often a consumer is changed before giving up, if other processes keep undoing it
 */
const MAX_CHANGES = 20

const NANOS_PER_MS = 1_000_000

/**
 * The settings of a consumer that would lose messages, or stop them from arriving, if they were others. `provision()` sets
 * these on one that exists, such as one that was made by hand.
 */
const CONSUMER_SETTINGS = {
  // The bus decides when a message has been tried often enough. NATS would only stop delivering it.
  max_deliver: -1,
  // Otherwise messages that are held up would stop others from being delivered
  max_ack_pending: -1,
  // Otherwise NATS deletes a consumer that nothing has read for this long, with what it has yet to receive
  inactive_threshold: 0,
  headers_only: false
}

/**
 * The subjects a consumer receives, or `undefined` for one that receives all of its stream
 */
export const subjectsOf = ({ config }: ConsumerInfo): string[] | undefined => {
  if (config.filter_subjects?.length) {
    return config.filter_subjects
  }
  return config.filter_subject ? [config.filter_subject] : undefined
}

/**
 * Whether the transport created a consumer, so it may remove its subjects
 */
export const isCreatedByBus = ({ config }: ConsumerInfo): boolean =>
  config.metadata?.['created-by'] === CREATED_BY['created-by']

/**
 * A consumer of the queue, and what it has to receive
 */
export interface NatsConsumerNeeded extends NatsConsumerName {
  subjects: string[]
}

/**
 * Creates and checks the streams and consumers of the queue
 */
export class NatsProvisioner {
  /**
   * @param connection the transport's connection
   * @param names the names of the queue's streams and subjects
   * @param topology what the queue needs
   * @param settings how to create streams and consumers
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly names: NatsNames,
    private readonly topology: NatsTopology,
    private readonly settings: {
      ackWaitMs: Milliseconds
      replicas: number | undefined
    },
    private readonly getLogger: () => Logger
  ) {}

  /**
   * Creates what's missing, as `Transport.provision()` describes
   */
  async provision(
    options: TransportProvisionOptions
  ): Promise<ProvisioningPlan> {
    const plan = this.topology.plan(options)
    if (options.dryRun) {
      return plan
    }
    this.getLogger().info('Provisioning nats transport', {
      resources: plan.resources.length
    })
    await this.ensureStream(this.topology.messages)
    if (options.sendOnly) {
      return plan
    }
    await this.ensureStream(this.topology.queue)
    await this.ensureStream(this.topology.deadLetters)
    const { needed, missingTopics } = await this.findNeeded(options)
    if (missingTopics.length) {
      throw new ResourcesNotProvisioned('NatsTransport', missingTopics)
    }
    // Before any consumer is created, so that none is left behind
    for (const { stream } of needed) {
      await this.refuseInactiveLimit(stream)
    }
    for (const consumer of needed) {
      await this.ensureConsumer(consumer)
    }
    return plan
  }

  /**
   * Finds the consumers to receive from, and what doesn't exist, with read-only calls
   * @returns a description of each thing that's missing, and the shortest lease of the consumers that aren't
   * @throws NatsStreamLimitsInactiveThreshold if resources are verified, and a stream limits its consumers'
   * `inactive_threshold`
   */
  async check(
    options: Pick<
      TransportInitializationOptions,
      | 'handledMessageNames'
      | 'topicIdentifiers'
      | 'sendOnly'
      | 'verifyResources'
    >
  ): Promise<{
    consumers: NatsConsumerName[]
    missing: string[]
    leaseMs: Milliseconds | undefined
  }> {
    const streams = [
      this.topology.messages,
      ...(options.sendOnly ? [] : [this.topology.deadLetters])
    ]
    const missing: string[] = []
    for (const { name, subjects } of streams) {
      const [found] = await this.connection.findStreams(subjects[0])
      if (!found) {
        missing.push(`NATS stream ${name}`)
      }
    }
    if (options.sendOnly) {
      return { consumers: [], missing, leaseMs: undefined }
    }
    const { needed, missingTopics } = await this.findNeeded(options)
    missing.push(...missingTopics)
    const leases: Milliseconds[] = []
    for (const { stream, consumer, subjects } of needed) {
      const info = await this.findConsumer(stream, consumer)
      // Only when something is wrong, since the service may not be allowed to read a stream at runtime
      if (
        options.verifyResources &&
        (!info || info.config.inactive_threshold)
      ) {
        await this.refuseInactiveLimit(stream).catch(error => {
          // What's wrong with the consumer is named below instead
          if (!(error instanceof NatsPermissionDenied) && !isNotFound(error)) {
            throw error
          }
        })
      }
      if (!info) {
        missing.push(describeConsumer(stream, consumer))
        continue
      }
      const problem =
        findFixedProblem(info) ??
        findOther(info, ['max_deliver', 'inactive_threshold', 'headers_only'])
      if (problem) {
        missing.push(`${describeConsumer(stream, consumer)} with ${problem}`)
      }
      leases.push(ackWaitOf(info))
      const received = subjectsOf(info)
      missing.push(
        ...subjects
          .filter(
            subject => received && !received.some(own => covers(own, subject))
          )
          .map(subject => `NATS subscription ${subject} -> ${consumer}`)
      )
    }
    return {
      consumers: needed,
      missing,
      leaseMs: leases.length ? Math.min(...leases) : undefined
    }
  }

  /**
   * Works out the consumers that the queue needs, and looks up the streams of the topics of custom handlers
   */
  async findNeeded(
    options: HandledMessages
  ): Promise<{ needed: NatsConsumerNeeded[]; missingTopics: string[] }> {
    const { names } = this
    const subjects = new Map([
      [names.messagesStream, new Set(this.topology.handledSubjects(options))]
    ])
    const missingTopics: string[] = []
    for (const topic of new Set(options.topicIdentifiers)) {
      const streams = await this.connection.findStreams(topic)
      if (!streams.length) {
        missingTopics.push(`NATS stream with the subject ${topic}`)
      }
      for (const stream of streams) {
        subjects.set(stream, (subjects.get(stream) ?? new Set()).add(topic))
      }
    }
    return {
      needed: [
        {
          stream: names.queueStream,
          consumer: names.consumer,
          subjects: [names.queueSubject]
        },
        ...[...subjects]
          .filter(([, wanted]) => wanted.size)
          .map(([stream, wanted]) => ({
            stream,
            consumer:
              stream === names.messagesStream
                ? names.consumer
                : names.topicConsumer,
            subjects: withoutCovered([...wanted])
          }))
      ],
      missingTopics
    }
  }

  /**
   * Gets a consumer, or `undefined` if it or its stream doesn't exist
   */
  async findConsumer(
    stream: string,
    consumer: string
  ): Promise<ConsumerInfo | undefined> {
    try {
      return await this.connection.callApi(async manager =>
        manager.consumers.info(stream, consumer)
      )
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
  }

  /**
   * NATS gives a stream's limit to each of its consumers, instead of the 0 that they need
   * @throws NatsStreamLimitsInactiveThreshold if the stream has one for `inactive_threshold`
   */
  private async refuseInactiveLimit(stream: string): Promise<void> {
    const { config } = await this.connection.callApi(async manager =>
      manager.streams.info(stream)
    )
    const limit = config.consumer_limits?.inactive_threshold
    if (limit) {
      throw new NatsStreamLimitsInactiveThreshold(stream, limit / NANOS_PER_MS)
    }
  }

  /**
   * Creates a stream, or checks that the one there keeps messages as the transport needs it to
   */
  private async ensureStream(definition: NatsStreamDefinition): Promise<void> {
    const { name } = definition
    const replicas = this.settings.replicas ?? DEFAULT_REPLICAS
    try {
      await this.createStream(definition, replicas)
    } catch (error) {
      if (
        isApiError(error, REPLICAS_NOT_SUPPORTED) &&
        this.settings.replicas === undefined
      ) {
        await this.ensureStreamWithoutCluster(definition)
        return
      }
      await this.handleStreamError(definition, replicas, error)
    }
    this.getLogger().debug('NATS stream is provisioned', { stream: name })
  }

  private async ensureStreamWithoutCluster(
    definition: NatsStreamDefinition
  ): Promise<void> {
    try {
      await this.createStream(definition, 1)
    } catch (error) {
      await this.handleStreamError(definition, 1, error)
    }
  }

  private async createStream(
    { name, subjects, retention, allowsSchedules }: NatsStreamDefinition,
    replicas: number
  ): Promise<void> {
    await this.connection.callApi(async manager =>
      manager.streams.add({
        name,
        subjects,
        retention,
        storage: 'file',
        num_replicas: replicas,
        metadata: CREATED_BY,
        ...(allowsSchedules && { allow_msg_schedules: true })
      })
    )
  }

  /**
   * Resolves if the stream exists and can be used
   */
  private async handleStreamError(
    definition: NatsStreamDefinition,
    replicas: number,
    error: unknown
  ): Promise<void> {
    const { name, subjects } = definition
    if (isApiError(error, STREAM_EXISTS)) {
      const { config } = await this.connection.callApi(async manager =>
        manager.streams.info(name)
      )
      const problem = findProblem(definition, config)
      if (problem) {
        throw new NatsStreamNotUsable(name, problem)
      }
      return
    }
    if (isApiError(error, STREAM_SUBJECTS_OVERLAP)) {
      throw new NatsStreamNotUsable(
        name,
        `another stream has some of its subjects, which are ${subjects.join(' and ')}`,
        error
      )
    }
    if (isApiError(error, CLUSTER_NO_PEERS, REPLICAS_NOT_SUPPORTED)) {
      throw new NatsReplicasNotAvailable(name, replicas, error)
    }
    throw error
  }

  /**
   * Creates a consumer, or adds what it doesn't receive yet to the one there. It never removes a subject, so the version of
   * the service that's running keeps receiving what it handles.
   */
  private async ensureConsumer({
    stream,
    consumer,
    subjects
  }: NatsConsumerNeeded): Promise<void> {
    const ackWait = this.settings.ackWaitMs * NANOS_PER_MS
    for (let change = 0; change < MAX_CHANGES; change++) {
      const info = await this.findConsumer(stream, consumer)
      const received = info && subjectsOf(info)
      const missing = received
        ? subjects.filter(
            subject => !received.some(own => covers(own, subject))
          )
        : []
      const problem = info && findFixedProblem(info)
      if (problem) {
        throw new NatsConsumerNotUsable(consumer, stream, `it needs ${problem}`)
      }
      if (
        info &&
        !missing.length &&
        info.config.ack_wait === ackWait &&
        !findOther(info, settingNames)
      ) {
        return
      }
      await this.connection
        .callApi(async manager =>
          info
            ? manager.consumers.update(stream, consumer, {
                ack_wait: ackWait,
                ...CONSUMER_SETTINGS,
                ...(received &&
                  missing.length && {
                    filter_subjects: withoutCovered([...received, ...missing])
                  })
              })
            : manager.consumers.add(stream, {
                durable_name: consumer,
                ack_policy: 'explicit',
                ack_wait: ackWait,
                ...CONSUMER_SETTINGS,
                max_waiting: MAX_WAITING,
                // A work queue only allows all
                deliver_policy:
                  stream === this.names.queueStream ? 'all' : 'new',
                filter_subjects: subjects,
                metadata: CREATED_BY
              })
        )
        .catch(error => {
          // Another process created it
          if (!isApiError(error, CONSUMER_NAME_IN_USE, CONSUMER_EXISTS)) {
            throw error
          }
        })
      if (info) {
        await sleep(RECHECK_AFTER_MS)
      }
    }
    throw new ResourcesNotProvisioned('NatsTransport', [
      `${describeConsumer(stream, consumer)} with the subjects ${subjects.join(', ')}, which other processes kept removing`
    ])
  }
}

/**
 * Leaves out the subjects that another one matches too, since NATS doesn't allow both on a consumer
 */
const withoutCovered = (subjects: string[]): string[] => {
  const unique = [...new Set(subjects)]
  return unique.filter(
    subject =>
      !unique.some(other => other !== subject && covers(other, subject))
  )
}

type ConsumerSetting = keyof typeof CONSUMER_SETTINGS

const settingNames = Object.keys(CONSUMER_SETTINGS) as ConsumerSetting[]

/**
 * Finds a setting that `provision()` would change. The server leaves out those that are 0 or false.
 * @returns the setting a consumer should have, and the one it has
 */
const findOther = (
  { config }: ConsumerInfo,
  settings: ConsumerSetting[]
): string | undefined => {
  const setting = settings.find(
    name => (config[name] || 0) !== (CONSUMER_SETTINGS[name] || 0)
  )
  return (
    setting &&
    `${setting} ${CONSUMER_SETTINGS[setting]}, which is ${config[setting]}`
  )
}

/**
 * Finds a setting that would lose messages, or stop them from arriving, and that NATS can't change
 * @returns the setting a consumer should have, and the one it has
 */
const findFixedProblem = ({ config }: ConsumerInfo): string | undefined => {
  if (config.ack_policy !== 'explicit') {
    return `ack_policy explicit, which is ${config.ack_policy}`
  }
  return config.deliver_subject
    ? `no deliver_subject, which is ${config.deliver_subject}`
    : undefined
}

/**
 * Finds what would lose messages, or stop them from arriving, in the settings of a stream that exists
 */
const findProblem = (
  { subjects, retention, allowsSchedules }: NatsStreamDefinition,
  config: StreamConfig
): string | undefined => {
  const lacking = subjects.filter(
    subject => !config.subjects.some(own => covers(own, subject))
  )
  if (lacking.length) {
    return `it doesn't have the subject${lacking.length > 1 ? 's' : ''} ${lacking.join(' and ')}`
  }
  if (config.retention !== retention) {
    return `its retention is ${config.retention}, and it has to be ${retention}`
  }
  if (allowsSchedules && !config.allow_msg_schedules) {
    return "it doesn't allow scheduled messages, which retries need. Set allow_msg_schedules on it"
  }
  return undefined
}
