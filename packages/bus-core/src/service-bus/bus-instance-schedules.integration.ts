import {
  Command,
  defineCommand,
  defineEvent,
  Event,
  MessageAttributes
} from '@node-ts/bus-messages'
import { inspect } from 'node:util'
import { handlerFor } from '../handler'
import { OutgoingMessage } from '../outgoing-message'
import {
  MessageTopicVerificationNotSupported,
  ResourcesNotProvisioned
} from '../provisioning'
import { Receiver } from '../receiver'
import {
  defineSchedule,
  InvalidSchedule,
  Occurrence,
  Schedule,
  ScheduleAlreadyRegistered,
  ScheduledMessageInvalid,
  SchedulesNotSupported,
  ScheduleStoreTimedOut
} from '../schedule'
import { LifecycleQueue, RecordingLogger, TestMismatchedCommand } from '../test'
import {
  MessageNotSendable,
  TransportOutgoingMessage,
  TransportProvisionOptions
} from '../transport'
import {
  BeginTransactionOptions,
  defineWorkflow,
  InMemoryPersistence,
  PersistenceInitializationOptions,
  PersistenceProvisionOptions,
  WorkflowState,
  WorkflowStateNameReserved,
  WorkflowStateQuery,
  WorkflowStateVersionConflict
} from '../workflow'
import { Bus } from './bus'
import { BusConfiguration } from './bus-configuration'
import { BusInstance } from './bus-instance'
import { BusState } from './bus-state'
import { BusAlreadyInitialized, InvalidOperation } from './error'

const SECRET = 'a-secret-value'
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const STARTED_AT = Date.parse('2027-03-01T00:30:00.000Z')

const CreateReport = defineCommand('@node-ts/bus-core/create-report')<{
  hour: string
  secret: string
}>()
const ReportDue = defineEvent('@node-ts/bus-core/report-due')()

const at = (hour: number): string =>
  new Date(Date.parse('2027-03-01T00:00:00.000Z') + hour * HOUR).toISOString()

const createReport = ({ scheduledFor }: Occurrence) =>
  CreateReport({ hour: scheduledFor.toISOString(), secret: SECRET })

const hourly = defineSchedule('hourly-report', {
  cron: '0 * * * *',
  timeZone: 'UTC',
  send: createReport
})

/**
 * An in-memory queue that keeps what's sent to it
 */
class ReportQueue extends LifecycleQueue {
  readonly sent: { hour: string; messageId: string }[] = []
  readonly published: string[] = []

  override async send<TCommand extends Command>(
    command: TCommand,
    attributes?: MessageAttributes
  ): Promise<void> {
    const { hour } = command as unknown as { hour: string }
    this.sent.push({ hour, messageId: attributes!.messageId! })
    await super.send(command, attributes)
  }

  override async publish<TEvent extends Event>(
    event: TEvent,
    attributes?: MessageAttributes
  ): Promise<void> {
    this.published.push(event.$name)
    await super.publish(event, attributes)
  }

  get hours(): string[] {
    return this.sent.map(({ hour }) => hour)
  }
}

/**
 * An in-memory persistence that records what's asked of it, and can be told to fail or not to answer
 */
class ReportPersistence extends InMemoryPersistence {
  readonly calls: string[] = []
  provisioned: PersistenceProvisionOptions | undefined
  initialized: PersistenceInitializationOptions | undefined
  before: ((call: string) => Promise<void>) | undefined
  /**
   * Whether it finds nothing, as if its rows were removed
   */
  isEmptied = false
  numOpen = 0
  mostOpen = 0

  async provision(options: PersistenceProvisionOptions) {
    this.provisioned = options
    return { adapter: 'ReportPersistence', resources: [] }
  }

  override async initialize(
    options: PersistenceInitializationOptions
  ): Promise<void> {
    this.initialized = options
    await super.initialize(options)
  }

  override async getWorkflowState<TWorkflowState extends WorkflowState>(
    options: WorkflowStateQuery<TWorkflowState>
  ): Promise<TWorkflowState[]> {
    await this.record('getWorkflowState')
    return this.isEmptied ? [] : super.getWorkflowState(options)
  }

  override async saveWorkflowState<TWorkflowState extends WorkflowState>(
    state: TWorkflowState
  ): Promise<void> {
    await this.record('saveWorkflowState')
    await super.saveWorkflowState(state)
  }

  override async beginTransaction(options?: BeginTransactionOptions) {
    await this.record(`beginTransaction ${JSON.stringify(options)}`)
    const transaction = await super.beginTransaction()
    this.mostOpen = Math.max(this.mostOpen, ++this.numOpen)
    const end = (statement: 'commit' | 'rollback') => async () => {
      await this.record(statement)
      await transaction[statement]()
      this.numOpen--
    }
    return {
      ...transaction,
      storeOutgoingMessages: async (messages: OutgoingMessage[]) => {
        const duplicateIds = await transaction.storeOutgoingMessages(messages)
        await this.record('storeOutgoingMessages')
        return duplicateIds
      },
      commit: end('commit'),
      rollback: end('rollback')
    }
  }

  override async removeIncomingMessagesBefore(before: Date, limit: number) {
    await this.record('removeIncomingMessagesBefore')
    return super.removeIncomingMessagesBefore(before, limit)
  }

  private async record(call: string): Promise<void> {
    this.calls.push(call)
    await this.before?.(call)
  }
}

/**
 * Waits on the fake clock, which the bus' own `sleep()` doesn't
 */
const sleepOnTimer = async (ms: number): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, ms)
  })

const errorOf = async (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => undefined,
    (error: unknown) => error
  )

describe('BusInstance', () => {
  let logger: RecordingLogger
  let queue: ReportQueue
  let persistence: ReportPersistence
  const buses: BusInstance[] = []

  const configure = (): BusConfiguration =>
    Bus.configure()
      .withLogger(logger.factory)
      .withTransport(queue)
      .withPersistence(persistence)

  const build = (configuration: BusConfiguration): BusInstance => {
    const bus = configuration.build()
    buses.push(bus)
    return bus
  }

  const start = async (
    schedule: Schedule = hourly,
    configuration = configure()
  ): Promise<BusInstance> => {
    const bus = build(configuration.withSchedule(schedule))
    await bus.initialize()
    await bus.start()
    return bus
  }

  const pass = async (ms: number) => jest.advanceTimersByTimeAsync(ms)

  /**
   * Disposes on the fake clock
   */
  const dispose = async (bus: BusInstance) => {
    buses.splice(buses.indexOf(bus), 1)
    let isDone = false
    const done = bus.dispose().finally(() => (isDone = true))
    while (!isDone) {
      await pass(100)
    }
    await done
  }

  beforeEach(() => {
    jest.useFakeTimers({ now: STARTED_AT })
    logger = new RecordingLogger()
    queue = new ReportQueue()
    persistence = new ReportPersistence()
  })

  afterEach(async () => {
    persistence.before = undefined
    for (const bus of [...buses]) {
      await dispose(bus)
    }
    jest.useRealTimers()
  })

  describe('when a bus with a schedule is configured', () => {
    it('should refuse a second schedule with the same id', () => {
      expect(() => configure().withSchedule(hourly, { ...hourly })).toThrow(
        ScheduleAlreadyRegistered
      )
    })

    it.each([undefined, null, {}, 'hourly'])(
      'should refuse %p as a schedule',
      value => {
        const add = () => configure().withSchedule(value as unknown as Schedule)
        expect(add).toThrow(InvalidSchedule)
        expect(add).toThrow('look for a circular import')
      }
    )

    it('should name a message that is passed as a schedule, but not what it holds', () => {
      const message = CreateReport({ hour: at(1), secret: SECRET })
      let error: unknown
      try {
        configure().withSchedule(message as unknown as Schedule)
      } catch (e) {
        error = e
      }
      const text = inspect(error, { depth: null, showHidden: true })
      expect(text).toContain(CreateReport.NAME)
      expect(text).not.toContain(SECRET)
    })

    it('should refuse one once the bus is built', () => {
      const configuration = configure()
      build(configuration)
      expect(() => configuration.withSchedule(hourly)).toThrow(
        BusAlreadyInitialized
      )
    })

    it('should not build on a persistence without transactions', () => {
      Object.defineProperty(persistence, 'beginTransaction', {
        value: undefined
      })
      expect(() => configure().withSchedule(hourly).build()).toThrow(
        SchedulesNotSupported
      )
    })

    it.each<[string, (c: BusConfiguration) => BusConfiguration]>([
      ['asSendOnly()', c => c.asSendOnly()],
      ['withReceiver()', c => c.withReceiver({} as Receiver)]
    ])('should not build with %s, which never starts', (name, change) => {
      expect(() => change(configure()).withSchedule(hourly).build()).toThrow(
        new RegExp(`${name.replace('()', '')}.*can't have schedules`)
      )
    })

    it('should not build on a transport without a name', () => {
      Object.defineProperty(queue, 'endpointName', { value: '' })
      expect(() => configure().withSchedule(hourly).build()).toThrow(
        InvalidOperation
      )
    })
  })

  describe('when a bus with a schedule is initialized', () => {
    class TopicQueue extends ReportQueue {
      readonly hasMessageTopics: boolean = true
      checked: string[] | undefined
      missing: string[] = []

      findMissingMessageTopics? = async (names: string[]) => {
        this.checked = names
        return this.missing
      }
    }
    let topics: TopicQueue

    beforeEach(() => {
      topics = new TopicQueue()
      queue = topics
    })

    it('should ask the persistence for its table and for transactions', async () => {
      await build(configure().withSchedule(hourly)).initialize()
      expect(persistence.initialized).toMatchObject({ outbox: true })
      expect(
        persistence.initialized!.workflows.map(
          ({ workflowStateType, lookupFields }) => [
            new workflowStateType().$name,
            lookupFields
          ]
        )
      ).toEqual([['bus_schedules', ['key']]])
    })

    it('should check the topic of its message, and only that', async () => {
      const bus = build(
        configure().withSentMessages(ReportDue).withSchedule(hourly)
      )
      await bus.initialize()
      expect(topics.checked).toEqual([CreateReport.NAME])
    })

    it('should not initialize without that topic', async () => {
      topics.missing = [`topic ${CreateReport.NAME}`]
      const bus = build(configure().withSchedule(hourly))
      expect(await errorOf(bus.initialize())).toBeInstanceOf(
        ResourcesNotProvisioned
      )
    })

    it('should not check it with withResourceVerification(false)', async () => {
      const bus = build(
        configure().withSchedule(hourly).withResourceVerification(false)
      )
      await bus.initialize()
      expect(topics.checked).toBeUndefined()
    })

    it('should say what to do if the transport cannot check it', async () => {
      topics.findMissingMessageTopics = undefined
      const bus = build(configure().withSchedule(hourly))
      const error = await errorOf(bus.initialize())
      expect(error).toBeInstanceOf(MessageTopicVerificationNotSupported)
      expect((error as MessageTopicVerificationNotSupported).help).toContain(
        'withResourceVerification(false)'
      )
    })

    it('should say as it provisions that its topic will be checked', async () => {
      let isChecked: boolean | undefined
      Object.defineProperty(topics, 'provision', {
        value: async (options: TransportProvisionOptions) => {
          isChecked = options.verifyMessageTopics
          return { adapter: 'TopicQueue', resources: [] }
        }
      })
      await build(configure().withSchedule(hourly)).provision()
      expect(isChecked).toEqual(true)
    })

    it('should provision its topic', async () => {
      const bus = build(configure().withSchedule(hourly))
      expect(await bus.getProvisionedMessageNames()).toEqual([
        CreateReport.NAME
      ])
    })

    it('should not take a workflow whose state has the name of its table', async () => {
      class Taken extends WorkflowState {
        static readonly NAME = 'bus_schedules'
        $name = Taken.NAME
      }
      const bus = build(
        configure()
          .withWorkflow(defineWorkflow(Taken).startedBy(ReportDue, () => ({})))
          .withSchedule(hourly)
      )
      expect(await errorOf(bus.initialize())).toBeInstanceOf(
        WorkflowStateNameReserved
      )
    })
  })

  describe('when the function of a schedule is wrong', () => {
    const withFunction = (send: unknown): Schedule =>
      defineSchedule('wrong', {
        cron: '0 * * * *',
        timeZone: 'UTC',
        send: send as typeof createReport
      })

    it.each<[string, unknown, string]>([
      [
        'throws',
        () => {
          throw new Error('no config')
        },
        'its function threw'
      ],
      ['returns nothing', () => undefined, "didn't return a message"],
      [
        'returns one whose NAME is another',
        () => new TestMismatchedCommand(),
        TestMismatchedCommand.NAME
      ],
      ['is async', async () => Promise.reject(new Error('later')), 'is async']
    ])(
      'should not initialize or touch the database if it %s',
      async (_name, send, text) => {
        const bus = build(configure().withSchedule(withFunction(send)))
        const error = await errorOf(bus.initialize())
        expect(error).toBeInstanceOf(ScheduledMessageInvalid)
        expect((error as ScheduledMessageInvalid).scheduleId).toEqual('wrong')
        expect(String(error)).toContain(text)
        expect(persistence.initialized).toBeUndefined()
      }
    )

    it('should not initialize if the transport refuses its message', async () => {
      Object.defineProperty(queue, 'assertSendable', {
        value: ({ message }: TransportOutgoingMessage) => {
          throw new MessageNotSendable(
            message.$name,
            'ReportQueue',
            'too large'
          )
        }
      })
      const bus = build(configure().withSchedule(hourly))
      const error = await errorOf(bus.initialize())
      expect(error).toBeInstanceOf(ScheduledMessageInvalid)
      expect(String(error)).toContain('hourly-report')
    })

    it('should log it if it only fails later, and send the next', async () => {
      let isFailing = false
      await start(
        withFunction((occurrence: Occurrence) => {
          if (isFailing) {
            throw new Error('briefly')
          }
          return createReport(occurrence)
        })
      )
      isFailing = true
      await pass(31 * MINUTE)
      expect(queue.hours).toEqual([])
      expect(logger.holding("Failed to send a schedule's message")).not.toEqual(
        []
      )
      isFailing = false
      await pass(HOUR)
      expect(queue.hours).toEqual([at(1), at(2)])
    })
  })

  describe('when a schedule is due', () => {
    it('should send at each time, with an id of its own', async () => {
      await start()
      await pass(3 * HOUR)
      expect(queue.hours).toEqual([at(1), at(2), at(3)])
      expect(
        new Set(queue.sent.map(({ messageId }) => messageId)).size
      ).toEqual(3)
    })

    it('should give a time the same id on every instance', async () => {
      const ids: string[] = []
      for (let instance = 0; instance < 2; instance++) {
        jest.setSystemTime(STARTED_AT)
        persistence = new ReportPersistence()
        queue = new ReportQueue()
        const bus = await start()
        await pass(HOUR)
        ids.push(...queue.sent.map(({ messageId }) => messageId))
        await dispose(bus)
      }
      expect(ids).toEqual([ids[0], ids[0]])
    })

    it('should publish an event', async () => {
      await start(
        defineSchedule('due', { every: HOUR, publish: () => ReportDue() })
      )
      await pass(HOUR)
      expect(queue.published).toEqual([ReportDue.NAME])
    })

    it('should be handled once by a bus with an inbox', async () => {
      const handled: string[] = []
      const configuration = configure()
        .withOutbox()
        .withHandler(
          handlerFor(CreateReport, ({ hour }) => void handled.push(hour))
        )
      await start(hourly, configuration)
      await pass(2 * HOUR)
      // The bus pauses its reading on the real clock
      await queue.idle()
      expect(handled).toEqual([at(1), at(2)])
    })

    it('should go through outgoing middleware', async () => {
      const names: string[] = []
      await start(
        hourly,
        configure().withMiddleware({
          outgoing: async ({ message }, next) => {
            names.push(message.$name)
            await next()
          }
        })
      )
      await pass(HOUR)
      expect(names).toEqual([CreateReport.NAME])
    })

    it('should limit how long the database waits for its transaction', async () => {
      await start()
      await pass(HOUR)
      expect(persistence.calls).toContain(
        'beginTransaction {"timeoutMs":10000}'
      )
    })

    it('should be sent by a scheduler, also once it was stopped and started again', async () => {
      const bus = await start(hourly, configure().asScheduler())
      await pass(HOUR)
      const stopped = bus.stop()
      await pass(1_000)
      await stopped
      await bus.start()
      await pass(HOUR)
      expect(queue.hours).toEqual([at(1), at(2)])
    })

    it('should give the message of another type another id', async () => {
      const ids: (string | undefined)[] = []
      for (const name of ['monthly', 'yearly']) {
        jest.setSystemTime(STARTED_AT)
        persistence = new ReportPersistence()
        queue = new ReportQueue()
        const bus = await start(
          defineSchedule('due', {
            every: HOUR,
            send: () => defineCommand(`@node-ts/bus-core/${name}`)()()
          }),
          configure().withMiddleware({
            outgoing: async ({ attributes }) => {
              ids.push(attributes.messageId)
            }
          })
        )
        await pass(HOUR)
        await dispose(bus)
      }
      expect(ids).toHaveLength(2)
      expect(ids[0]).not.toEqual(ids[1])
    })

    it('should not send a message of another type than before', async () => {
      let isOther = false
      await start(
        defineSchedule('fickle', {
          every: HOUR,
          publish: () =>
            isOther
              ? (CreateReport({
                  hour: '',
                  secret: SECRET
                }) as unknown as ReturnType<typeof ReportDue>)
              : ReportDue()
        })
      )
      isOther = true
      await pass(HOUR)
      expect(queue.published).toEqual([])
      expect(logger.holding(CreateReport.NAME)[0]).toContain("'fickle'")
    })

    it('should say that middleware dropped it, rather than that it was sent', async () => {
      await start(
        hourly,
        configure().withMiddleware({ outgoing: async () => undefined })
      )
      await pass(HOUR)
      expect(logger.holding("Sent a schedule's message")).toEqual([])
      expect(
        logger.holding("middleware dropped a schedule's message")
      ).toHaveLength(1)
    })

    it('should remove old inbox records, without withOutbox()', async () => {
      await start()
      await pass(2 * HOUR)
      expect(persistence.calls).toContain('removeIncomingMessagesBefore')
    })

    it('should warn that others cannot see what is kept in memory', async () => {
      await start()
      expect(
        logger.holding('Schedules are kept in ReportPersistence')
      ).toHaveLength(1)
    })

    it('should not log what it holds', async () => {
      await start()
      await pass(HOUR)
      expect(logger.holding("Sent a schedule's message")).toHaveLength(1)
      expect(logger.holding(SECRET)).toEqual([])
    })
  })

  describe('when several schedules are due at once', () => {
    const createReports = (count: number) =>
      Array.from({ length: count }, (_, n) =>
        defineSchedule(`report-${n}`, { every: HOUR, send: createReport })
      )
    const startAll = async (schedules: Schedule[]) => {
      const bus = build(configure().withSchedule(...schedules))
      await bus.initialize()
      await bus.start()
      return bus
    }

    it('should send two at a time', async () => {
      await startAll(createReports(6))
      persistence.before = async call =>
        call === 'commit' ? sleepOnTimer(1_000) : undefined
      await pass(30 * MINUTE + 10_000)
      expect(queue.hours).toHaveLength(6)
      expect(persistence.mostOpen).toEqual(2)
    })

    it('should wait for a random time first', async () => {
      const { random } = Math
      Math.random = () => 0.8
      try {
        await startAll(createReports(1))
        await pass(30 * MINUTE + 150)
        expect(queue.hours).toEqual([])
        await pass(100)
        expect(queue.hours).toEqual([at(1)])
      } finally {
        Math.random = random
      }
    })

    it('should not have the others wait for a slow broker', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      const send = queue.send.bind(queue)
      let numSends = 0
      Object.defineProperty(queue, 'send', {
        value: async (...args: Parameters<typeof send>) => {
          if (++numSends <= 2) {
            await promise
          }
          await send(...args)
        }
      })
      await startAll(createReports(4))
      await pass(30 * MINUTE + 1_000)
      expect(queue.hours).toHaveLength(2)
      resolve()
    })

    it('should read a few at a time as it starts', async () => {
      const bus = build(configure().withSchedule(...createReports(10)))
      await bus.initialize()
      persistence.before = async call =>
        call === 'getWorkflowState' ? sleepOnTimer(1_000) : undefined
      const started = bus.start()
      await pass(2_500)
      expect(bus.state).toEqual(BusState.Started)
      await started
    })

    it('should read no more once it is stopped', async () => {
      const bus = build(configure().withSchedule(...createReports(100)))
      await bus.initialize()
      persistence.before = async call =>
        call === 'getWorkflowState' ? sleepOnTimer(1_000) : undefined
      const started = bus.start()
      await pass(1_500)
      const from = Date.now()
      await dispose(bus)
      await started
      expect(Date.now() - from).toBeLessThanOrEqual(2_000)
    })
  })

  describe('when a schedule takes too long to send', () => {
    const due = defineSchedule('due', {
      every: HOUR,
      publish: () => ReportDue()
    })
    const isSending = (call: string) => call.startsWith('beginTransaction')

    describe('because middleware never returns', () => {
      let release: (() => void)[]

      beforeEach(async () => {
        release = []
        const bus = build(
          configure()
            .withMiddleware({
              outgoing: async ({ message }, next) => {
                if (message.$name === ReportDue.NAME) {
                  await new Promise<void>(resolve => release.push(resolve))
                }
                await next()
              }
            })
            .withSchedule(due, { ...due, id: 'also-due' }, hourly)
        )
        await bus.initialize()
        await bus.start()
      })

      afterEach(() => release.forEach(resolve => resolve()))

      it('should roll back, and keep sending the other schedules', async () => {
        await pass(30 * MINUTE + 15_500)
        expect(release).toHaveLength(2)
        expect(persistence.numOpen).toEqual(0)
        await pass(2 * HOUR)
        expect(queue.hours).toEqual([at(1), at(2), at(3)])
      })

      it('should send nothing if it returns after all', async () => {
        await pass(30 * MINUTE + 15_500)
        release.splice(0).forEach(resolve => resolve())
        await pass(100)
        expect(queue.published).toEqual([])
      })

      it('should send it with the next try', async () => {
        await pass(30 * MINUTE + 17_000)
        expect(release).toHaveLength(4)
        release.splice(0).forEach(resolve => resolve())
        await pass(1_000)
        expect(queue.published).toEqual([ReportDue.NAME, ReportDue.NAME])
      })
    })

    it('should not send if the database only answers after that', async () => {
      const created: Date[] = []
      await start({
        ...hourly,
        createMessage: occurrence => {
          created.push(occurrence.scheduledFor)
          return createReport(occurrence)
        }
      })
      created.length = 0
      const { promise, resolve } = Promise.withResolvers<void>()
      persistence.before = async call => (isSending(call) ? promise : undefined)
      await pass(30 * MINUTE + 15_500)
      persistence.before = undefined
      resolve()
      await pass(100)
      expect(created).toEqual([])
      expect(persistence.numOpen).toEqual(0)
    })

    it('should not commit if it was storing the message', async () => {
      await start()
      const { promise, resolve } = Promise.withResolvers<void>()
      persistence.before = async call =>
        call === 'storeOutgoingMessages' ? promise : undefined
      await pass(30 * MINUTE + 15_500)
      persistence.before = undefined
      resolve()
      await pass(100)
      expect(persistence.calls).toContain('rollback')
      expect(persistence.calls).not.toContain('commit')
      expect(queue.hours).toEqual([])
    })

    it('should only hold two connections if middleware ends while the database does not answer', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      await start(
        hourly,
        configure()
          .withMiddleware({
            outgoing: async (_, next) => {
              await sleepOnTimer(20_000)
              await next()
            }
          })
          .withSchedule(due, { ...due, id: 'also-due' })
      )
      persistence.before = async call =>
        call === 'rollback' ? promise : undefined
      await pass(3 * HOUR)
      expect(persistence.mostOpen).toEqual(2)
      resolve()
    })

    describe('and the database never answers', () => {
      let bus: BusInstance
      let resolve: () => void

      beforeEach(async () => {
        const answered = Promise.withResolvers<void>()
        resolve = answered.resolve
        bus = await start(
          hourly,
          configure().withSchedule(due, { ...due, id: 'also-due' })
        )
        persistence.calls.length = 0
        persistence.before = async call =>
          isSending(call) || call === 'rollback' ? answered.promise : undefined
        await pass(3 * HOUR)
      })

      it('should only hold two connections, and go on once one is free', async () => {
        expect(persistence.calls.filter(isSending)).toHaveLength(2)
        expect(queue.hours).toEqual([])
        persistence.before = undefined
        resolve()
        await pass(MINUTE)
        expect(queue.hours).toEqual([at(3)])
        expect(queue.published).toHaveLength(2)
      })

      it('should warn once for each schedule that waits for them', () => {
        const warnings = logger.holding('are held up')
        expect(warnings).toHaveLength(3)
        warnings.forEach(warning =>
          expect(warning).toMatch(/heldBy: \[ '[a-z-]+', '[a-z-]+', /)
        )
      })

      it('should still stop', async () => {
        const stopped = bus.stop()
        await pass(1_000)
        await stopped
        expect(bus.state).toEqual(BusState.Stopped)
        resolve()
      })
    })
  })

  describe('when the clock is set', () => {
    it('should not send again after it is set back', async () => {
      await start()
      await pass(2 * HOUR)
      jest.setSystemTime(STARTED_AT + HOUR)
      await pass(HOUR)
      expect(queue.hours).toEqual([at(1), at(2)])
    })

    it('should go on after it was a year ahead', async () => {
      jest.setSystemTime(STARTED_AT + 365 * 24 * HOUR)
      await start()
      await pass(HOUR)
      expect(queue.hours).toHaveLength(1)
      jest.setSystemTime(STARTED_AT)
      await pass(2 * HOUR)
      expect(queue.hours.slice(1)).toEqual([at(1), at(2)])
      expect(logger.holding('Synchronise the clocks')).toHaveLength(1)
    })

    it('should not miss a time that comes while it looks at the clock', async () => {
      await start({ ...hourly, cron: '* * * * *' })
      const due = STARTED_AT + MINUTE
      const now = Date.now
      let isFirstLook = true
      // As when a timer fires a millisecond early, which those of Node.js do
      Date.now = () => {
        if (
          isFirstLook &&
          now() >= due &&
          new Error().stack!.includes('schedule-runner')
        ) {
          isFirstLook = false
          return due - 1
        }
        return now()
      }
      await pass(2 * MINUTE + 1_000)
      Date.now = now
      expect(isFirstLook).toEqual(false)
      expect(queue.hours).toEqual([
        '2027-03-01T00:31:00.000Z',
        '2027-03-01T00:32:00.000Z'
      ])
    })

    it('should send the latest it slept through once', async () => {
      await start()
      jest.setSystemTime(STARTED_AT + 5 * HOUR)
      await pass(2 * MINUTE)
      expect(queue.hours).toEqual([at(5)])
    })
  })

  describe('when the bus restarts', () => {
    it('should only send the latest time it missed', async () => {
      await dispose(await start())
      await pass(5 * HOUR)
      queue = new ReportQueue()
      await start()
      await pass(MINUTE)
      expect(queue.hours).toEqual([at(5)])
    })

    it('should send the latest it missed, though the first to start had a clock far ahead', async () => {
      jest.setSystemTime(STARTED_AT + 400 * 24 * HOUR)
      await dispose(await start())
      jest.setSystemTime(STARTED_AT)
      queue = new ReportQueue()
      const bus = await start()
      await pass(HOUR)
      await dispose(bus)
      expect(queue.hours).toEqual([at(1)])
      await pass(5 * HOUR)
      queue = new ReportQueue()
      await start()
      await pass(MINUTE)
      expect(queue.hours).toEqual([at(6)])
    })

    it('should send nothing from before a schedule was added', async () => {
      await start()
      await pass(20 * MINUTE)
      expect(queue.hours).toEqual([])
    })
  })

  describe('when the database fails', () => {
    it('should not start, and be able to start later', async () => {
      const bus = build(configure().withSchedule(hourly))
      await bus.initialize()
      persistence.before = async () => Promise.reject(new Error('refused'))
      expect(String(await errorOf(bus.start()))).toContain('refused')
      expect(bus.state).toEqual(BusState.Stopped)
      expect(queue.count('start')).toEqual(0)
      persistence.before = undefined
      await bus.start()
      expect(bus.state).toEqual(BusState.Started)
    })

    it('should not start if it does not answer', async () => {
      const bus = build(configure().withSchedule(hourly))
      await bus.initialize()
      persistence.before = async () => new Promise(() => undefined)
      const error = errorOf(bus.start())
      await pass(16_000)
      expect(await error).toBeInstanceOf(ScheduleStoreTimedOut)
      expect(bus.state).toEqual(BusState.Stopped)
    })

    it('should try again when a query never answers', async () => {
      await start()
      let isFirst = true
      persistence.before = async call => {
        if (isFirst && call === 'getWorkflowState') {
          isFirst = false
          await new Promise(() => undefined)
        }
      }
      await pass(31 * MINUTE)
      expect(queue.hours).toEqual([at(1)])
      expect(logger.holding('within 15000ms')).toHaveLength(1)
    })

    it('should say which row it cannot save, and slow down', async () => {
      await start()
      let tries = 0
      persistence.before = async call => {
        if (call.startsWith('beginTransaction')) {
          tries++
          throw new WorkflowStateVersionConflict('bus_schedules', 'id', 1)
        }
      }
      await pass(40 * MINUTE)
      expect(tries).toBeLessThan(30)
      expect(logger.holding('bus_schedules')[0]).toContain('hourly-report')
    })

    it('should not wait past the next time after many failures', async () => {
      await start({ ...hourly, cron: '* * * * *' })
      persistence.before = async call => {
        if (call === 'getWorkflowState') {
          throw new Error('down')
        }
      }
      // It would try again 31 and 63 seconds after the first
      await pass(MINUTE + 50_000)
      persistence.before = undefined
      await pass(11_000)
      expect(queue.hours).toEqual(['2027-03-01T00:32:00.000Z'])
    })

    it('should save a schedule again whose row was removed', async () => {
      await start()
      persistence.isEmptied = true
      persistence.calls.length = 0
      persistence.before = async call => {
        persistence.isEmptied &&= call !== 'saveWorkflowState'
      }
      await pass(HOUR)
      expect(persistence.calls).toContain('saveWorkflowState')
      expect(queue.hours).toEqual([at(1)])
    })
  })

  describe('when the bus stops', () => {
    it('should not send what is due after', async () => {
      const bus = await start()
      const stopped = bus.stop()
      await pass(1_000)
      await stopped
      await pass(3 * HOUR)
      expect(queue.hours).toEqual([])
    })

    it('should wait for the message that is being sent', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      const bus = await start(
        hourly,
        configure().withMiddleware({
          outgoing: async (_context, next) => {
            await promise
            await next()
          }
        })
      )
      await pass(30 * MINUTE + 1_000)
      let isStopped = false
      const stopped = bus.stop().then(() => (isStopped = true))
      await pass(2_000)
      expect(isStopped).toEqual(false)
      resolve()
      await pass(1_000)
      await stopped
      expect(queue.hours).toEqual([at(1)])
    })

    it('should give up on one that never ends, and not send it later', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      const bus = await start(
        hourly,
        configure()
          .withShutdownTimeout(5_000)
          .withMiddleware({
            outgoing: async (_context, next) => {
              await promise
              await next()
            }
          })
      )
      await pass(30 * MINUTE + 1_000)
      const from = Date.now()
      await dispose(bus)
      expect(Date.now() - from).toBeLessThanOrEqual(6_000)
      resolve()
      await pass(1_000)
      expect(queue.hours).toEqual([])
    })

    it('should not create a message if the database only begins once it has given up', async () => {
      const { promise, resolve } = Promise.withResolvers<void>()
      const created: Date[] = []
      const bus = await start(
        defineSchedule('late', {
          every: HOUR,
          send: occurrence => {
            created.push(occurrence.scheduledFor)
            return createReport(occurrence)
          }
        }),
        configure().withShutdownTimeout(5_000)
      )
      created.length = 0
      persistence.before = async call =>
        call.startsWith('beginTransaction') ? promise : undefined
      await pass(30 * MINUTE + 1_000)
      await dispose(bus)
      resolve()
      await pass(1_000)
      expect(created).toEqual([])
    })
  })

  describe('when a bus has no schedule', () => {
    it('should ask nothing of the persistence, and set no timer', async () => {
      const timersBefore = jest.getTimerCount()
      const bus = build(configure().withDelayedDelivery({ dispatch: false }))
      await bus.provision()
      await bus.initialize()
      expect(jest.getTimerCount()).toEqual(timersBefore)
      await bus.start()
      await pass(3 * HOUR)
      expect(persistence.provisioned!.workflows).toEqual([])
      expect(persistence.initialized).toMatchObject({
        outbox: false,
        workflows: []
      })
      expect(persistence.calls).toEqual([])
      expect(logger.holding('chedule')).toEqual([])
    })
  })
})
