import { ConsumerInfo } from '@nats-io/jetstream'
import {
  Logger,
  ProvisionedResource,
  PruneResourcesMissing,
  PruningPlan,
  serializeError,
  TransportPruneOptions
} from '@node-ts/bus-core'
import { NatsMessagesUnread } from './error'
import { isNotFound, NatsTransportConnection } from './nats-connection'
import { covers, NatsNames } from './nats-names'
import {
  isCreatedByBus,
  NatsConsumerNeeded,
  NatsProvisioner,
  subjectsOf
} from './nats-provisioner'
import { describeConsumer } from './nats-subscription'
import { toSubscription } from './nats-topology'

/**
 * A subject that one of the queue's consumers receives, and the bus no longer handles
 */
interface OrphanedSubject {
  info: ConsumerInfo
  subject: string
}

/**
 * Finds and removes the subjects that the queue's consumers receive for messages the bus no longer handles.
 *
 * On other brokers, a removed subscription only stops new messages. NATS keeps the messages themselves in a stream that
 * consumers read, so it deletes those that this service hasn't received yet. So a subject that may have any is left as it is.
 */
export class NatsPruner {
  /**
   * @param connection the transport's connection
   * @param names the names of the queue's streams and subjects
   * @param provisioner works out what the queue needs
   * @param getLogger the transport's logger, which it only has once it's prepared
   */
  constructor(
    private readonly connection: NatsTransportConnection,
    private readonly names: NatsNames,
    private readonly provisioner: NatsProvisioner,
    private readonly getLogger: () => Logger
  ) {}

  /**
   * Finds the subjects, and with `apply`, removes them (see `NatsTransport.prune`)
   */
  async prune(options: TransportPruneOptions): Promise<PruningPlan> {
    const plan: PruningPlan = {
      adapter: 'NatsTransport',
      resources: [],
      removed: [],
      failed: [],
      notFound: []
    }
    const { needed: all, missingTopics } =
      await this.provisioner.findNeeded(options)
    // The queue's own stream has no subscriptions
    const needed = all.filter(({ stream }) => stream !== this.names.queueStream)
    const consumers = await this.findConsumers()
    const kept = options.keep.map(name => ({
      name,
      subjects: [name, this.messageSubjectOf(name)]
    }))
    const missing = [
      ...(options.allowMissing
        ? []
        : [...missingTopics, ...findMissing(needed, consumers)]),
      ...kept
        .filter(
          ({ subjects }) =>
            !consumers.some(info =>
              subjectsOf(info)?.some(subject => subjects.includes(subject))
            )
        )
        .map(({ name }) => `NATS subscription ${name} (to keep)`)
    ]
    if (missing.length) {
      throw new PruneResourcesMissing('NatsTransport', missing)
    }

    const keptSubjects = new Set(kept.flatMap(({ subjects }) => subjects))
    const orphaned = consumers
      .filter(isCreatedByBus)
      .flatMap(info =>
        (subjectsOf(info) ?? [])
          .filter(
            subject =>
              !keptSubjects.has(subject) &&
              !isNeeded(needed, info.stream_name, subject)
          )
          .map(subject => ({ info, subject }))
      )
    await this.select(plan, orphaned, options)
    return plan
  }

  /**
   * Reports the orphaned subjects that may be removed, and with `apply`, removes those without unread messages
   */
  private async select(
    plan: PruningPlan,
    orphaned: OrphanedSubject[],
    { apply, only }: TransportPruneOptions
  ): Promise<void> {
    const isApproved = ({ info, subject }: OrphanedSubject) =>
      !only || only.some(resource => isSame(resource, info, subject))
    const approved = orphaned.filter(isApproved)
    plan.notFound = (only ?? []).filter(
      resource =>
        resource.type === 'nats-subscription' &&
        !approved.some(({ info, subject }) => isSame(resource, info, subject))
    )
    if (approved.length < orphaned.length) {
      this.getLogger().warn(
        "Leaving subscriptions the bus no longer needs that weren't approved, since they were found after the approved list was made. Prune again to remove them.",
        { subscriptions: orphaned.length - approved.length }
      )
    }
    for (const { info, subject } of approved) {
      const resource = toSubscription(subject, info.name, info.stream_name)
      const findUnread = async () => {
        const unreadMessages = await this.countUnread(info, subject)
        if (!unreadMessages) {
          return undefined
        }
        resource.properties = { ...resource.properties, unreadMessages }
        return new NatsMessagesUnread(
          subject,
          info.stream_name,
          info.name,
          unreadMessages,
          (subjectsOf(info) ?? []).filter(
            other =>
              other !== subject &&
              !plan.removed.some(removed => isSame(removed, info, other))
          )
        )
      }
      const blocked = await findUnread()
      plan.resources.push(resource)
      if (!apply) {
        if (blocked) {
          this.getLogger().warn(`${blocked.message} ${blocked.help}`)
        }
        continue
      }
      try {
        if (blocked) {
          throw blocked
        }
        await this.remove(info.stream_name, info.name, subject, findUnread)
        plan.removed.push(resource)
      } catch (error) {
        this.getLogger().error('A subscription was not removed', {
          subject,
          consumer: info.name,
          error: serializeError(error)
        })
        plan.failed.push({ resource, error })
      }
    }
  }

  /**
   * Finds the consumers of the queue, also in the streams of custom handlers that were removed. Those have a consumer named
   * after the prefix and the queue.
   */
  private async findConsumers(): Promise<ConsumerInfo[]> {
    const { names } = this
    const streams = await this.connection.findStreams('>')
    const found: ConsumerInfo[] = []
    for (const stream of streams) {
      if (stream === names.queueStream || stream === names.deadLetterStream) {
        continue
      }
      const consumer = await this.provisioner.findConsumer(
        stream,
        stream === names.messagesStream ? names.consumer : names.topicConsumer
      )
      if (consumer) {
        found.push(consumer)
      }
    }
    return found
  }

  /**
   * Counts the messages of a subject that a consumer may not have received, or not settled. NATS only counts them for all the
   * subjects of a consumer together, so it's the most there can be.
   * @returns 0 only if there are certainly none
   * @throws any error, if it isn't known
   */
  private async countUnread(
    { stream_name: stream, name }: ConsumerInfo,
    subject: string
  ): Promise<number> {
    const {
      num_pending: pending,
      num_ack_pending: unsettled,
      ack_floor: { stream_seq: settledUpTo }
    } = await this.connection.callApi(async manager =>
      manager.consumers.info(stream, name)
    )
    if (!(pending + unsettled)) {
      return 0
    }
    // Everything up to there is settled, so what's left of the subject before it is waiting for another service
    const next = await this.connection.nextMessage(
      stream,
      settledUpTo + 1,
      subject
    )
    if (!next) {
      return 0
    }
    const { state } = await this.connection.callApi(async manager =>
      manager.streams.info(stream, { subjects_filter: subject })
    )
    const inStream = Object.values(state.subjects ?? {}).reduce(
      (total, count) => total + count,
      0
    )
    // One can have arrived, or been handled, between these requests
    return Math.max(1, Math.min(inStream, pending + unsettled))
  }

  /**
   * Removes a subject from a consumer, or the consumer if it was the last: one without subjects receives the whole stream.
   * @param findUnread looks for unread messages, as late as possible. One that's sent between that and the removal is still
   * deleted, since NATS can't do both at once.
   */
  private async remove(
    stream: string,
    consumer: string,
    subject: string,
    findUnread: () => Promise<Error | undefined>
  ): Promise<void> {
    this.getLogger().info('Removing a subscription', {
      stream,
      consumer,
      subject
    })
    const info = await this.provisioner.findConsumer(stream, consumer)
    const subjects = info && subjectsOf(info)
    if (!subjects?.includes(subject)) {
      return
    }
    const left = subjects.filter(other => other !== subject)
    const blocked = await findUnread()
    if (blocked) {
      throw blocked
    }
    try {
      await this.connection.callApi<unknown>(async manager =>
        left.length
          ? manager.consumers.update(stream, consumer, {
              filter_subjects: left
            })
          : manager.consumers.delete(stream, consumer)
      )
    } catch (error) {
      if (!isNotFound(error)) {
        throw error
      }
    }
  }

  private messageSubjectOf(name: string): string {
    try {
      return this.names.messageSubject(name)
    } catch {
      // Too long for one, so it's only looked for as it is
      return name
    }
  }
}

/**
 * Whether the bus still receives something through a subject, which it may do through one that's wider or narrower
 */
const isNeeded = (
  needed: NatsConsumerNeeded[],
  stream: string,
  subject: string
): boolean =>
  needed.some(
    consumer =>
      consumer.stream === stream &&
      consumer.subjects.some(
        other => covers(subject, other) || covers(other, subject)
      )
  )

/**
 * Whether a resource that an earlier `prune()` returned is a subject of a consumer
 */
const isSame = (
  { type, properties }: ProvisionedResource,
  info: ConsumerInfo,
  subject: string
): boolean =>
  type === 'nats-subscription' &&
  properties?.subject === subject &&
  properties.consumer === info.name &&
  properties.stream === info.stream_name

/**
 * Describes what the bus needs and its consumers don't receive
 */
const findMissing = (
  needed: NatsConsumerNeeded[],
  consumers: ConsumerInfo[]
): string[] =>
  needed.flatMap(({ stream, consumer, subjects }) => {
    const info = consumers.find(
      ({ stream_name, name }) => stream_name === stream && name === consumer
    )
    if (!info) {
      return [describeConsumer(stream, consumer)]
    }
    const received = subjectsOf(info)
    return subjects
      .filter(
        subject => received && !received.some(own => covers(own, subject))
      )
      .map(subject => `NATS subscription ${subject} -> ${consumer}`)
  })
