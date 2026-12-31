import {
  Command,
  defineCommand,
  MessageDeclaration
} from '@node-ts/bus-messages'
import { handlerFor } from '../handler'
import { Logger } from '../logger'
import { deadLetter, retry } from '../recoverability'
import { Bus, BusInstance } from '../service-bus'
import { InMemoryMessage, InMemoryQueue, TransportMessage } from '../transport'
import { Milliseconds } from '../util'
import { defineWorkflow } from './define-workflow'
import {
  WorkflowKeyMisconfigured,
  WorkflowKeysNotSupported,
  WorkflowKeysNotSupportedReason
} from './error'
import {
  MessageWorkflowMapping,
  StartingWorkflowState,
  WorkflowStartMapping
} from './message-workflow-mapping'
import {
  InMemoryPersistence,
  InsertWorkflowStateOptions,
  Persistence,
  PersistenceTransaction,
  WorkflowKeyHeld,
  WorkflowStateQuery
} from './persistence'
import { Workflow, WorkflowMapper } from './workflow'
import { WorkflowState, WorkflowStatus } from './workflow-state'

class ParcelState extends WorkflowState {
  static NAME = '@node-ts/bus-core/workflow-key-parcel-state'
  $name = ParcelState.NAME

  parcelId: string
  isPacked?: boolean
  isLabelled?: boolean
}

class TripState extends WorkflowState {
  static NAME = '@node-ts/bus-core/workflow-key-trip-state'
  $name = TripState.NAME

  tripId: string
  note?: string
}

class DepartureState extends WorkflowState {
  static NAME = '@node-ts/bus-core/workflow-key-departure-state'
  $name = DepartureState.NAME

  departsAt: Date
}

const PackParcel = defineCommand('@node-ts/bus-core/workflow-key-pack-parcel')<{
  parcelId: string
}>()
const LabelParcel = defineCommand(
  '@node-ts/bus-core/workflow-key-label-parcel'
)<{ parcelId: string }>()
const PlanTrip = defineCommand('@node-ts/bus-core/workflow-key-plan-trip')<{
  tripId: string
  note?: string
}>()
const ChangeTrip = defineCommand('@node-ts/bus-core/workflow-key-change-trip')<{
  tripId: string
  newTripId?: string
  isOver?: boolean
}>()

const SECRET = 'confidential-key'

const byParcelId = {
  lookup: ({ parcelId }: { parcelId: string }) => parcelId,
  mapsTo: 'parcelId',
  ifRunning: 'continue'
} as const

const byTripId = {
  lookup: ({ tripId }: { tripId: string }) => tripId,
  mapsTo: 'tripId'
} as const

const functionParcelWorkflow = defineWorkflow(ParcelState)
  .startedBy(PackParcel, byParcelId, (_message, { isLabelled }, ctx) =>
    isLabelled ? ctx.complete({ isPacked: true }) : { isPacked: true }
  )
  .startedBy(LabelParcel, byParcelId, (_message, { isPacked }, ctx) =>
    isPacked ? ctx.complete({ isLabelled: true }) : { isLabelled: true }
  )

type StartingParcel = StartingWorkflowState<ParcelState, 'parcelId'>

class ClassParcelWorkflow extends Workflow<ParcelState> {
  configureWorkflow(
    mapper: WorkflowMapper<ParcelState, ClassParcelWorkflow>
  ): void {
    mapper
      .withState(ParcelState)
      .startedBy(PackParcel, 'pack', byParcelId)
      .startedBy(LabelParcel, 'label', byParcelId)
  }

  pack(_message: Command, { isLabelled }: StartingParcel) {
    return isLabelled
      ? this.completeWorkflow({ isPacked: true })
      : { isPacked: true }
  }

  label(_message: Command, { isPacked }: StartingParcel) {
    return isPacked
      ? this.completeWorkflow({ isLabelled: true })
      : { isLabelled: true }
  }
}

interface Log {
  level: keyof Logger
  message: string
  meta: any
}

/**
 * Keeps what a bus logs
 */
const recordLogs = (logs: Log[]) => (): Logger => {
  const logAt =
    (level: keyof Logger) =>
    (message: string, meta?: object): void => {
      logs.push({ level, message, meta })
    }
  return {
    debug: logAt('debug'),
    trace: logAt('trace'),
    info: logAt('info'),
    warn: logAt('warn'),
    error: logAt('error'),
    fatal: logAt('fatal')
  }
}

describe('Workflow keys', () => {
  let bus: BusInstance | undefined
  let queue: InMemoryQueue
  let logs: Log[]

  const configure = (
    persistence: Persistence,
    outbox = false
  ): ReturnType<typeof Bus.configure> => {
    logs = []
    queue = new InMemoryQueue({ receiveTimeoutMs: 20 })
    const configuration = Bus.configure()
      .withLogger(recordLogs(logs))
      .withTransport(queue)
      .withPersistence(persistence)
    return outbox ? configuration.withOutbox() : configuration
  }

  // Any workflow, though a bus only takes those whose messages it knows and can restore
  const run = async (
    workflow: any,
    persistence: Persistence = new InMemoryPersistence()
  ) => {
    bus = configure(persistence).withWorkflow(workflow).build()
    await bus.initialize()
    await bus.start()
  }

  const send = async (...messages: Command[]) => {
    for (const message of messages) {
      await bus!.send(message)
      await queue.idle()
    }
  }

  const loggedErrors = () =>
    logs.flatMap(({ meta }) =>
      meta?.error ? [JSON.stringify(meta.error)] : []
    )

  /**
   * What a bus says when it's initialized, and disposes it
   */
  const initializationError = async (
    configuration: ReturnType<typeof Bus.configure>
  ): Promise<unknown> => {
    const failing = configuration.build()
    const error = await failing.initialize().then(
      () => undefined,
      (e: unknown) => e
    )
    await failing.dispose()
    return error
  }

  const tripsOf = async (persistence: Persistence, tripId: string) =>
    persistence.getWorkflowState<TripState>({
      workflowStateType: TripState,
      field: 'tripId',
      value: tripId,
      includeCompleted: true
    })

  afterEach(async () => {
    await bus?.dispose()
    bus = undefined
  })

  describe.each([
    ['a class workflow', ClassParcelWorkflow],
    ['a workflow declared with defineWorkflow', functionParcelWorkflow]
  ])('when %s is started by either of two messages', (_, workflow) => {
    it.each([
      ['one', PackParcel, LabelParcel],
      ['the other', LabelParcel, PackParcel]
    ])(
      'should complete one instance when %s comes first',
      async (_name, first, second) => {
        const persistence = new InMemoryPersistence()
        const configuration = configure(persistence)
        bus = (
          typeof workflow === 'function'
            ? configuration.withWorkflow(workflow)
            : configuration.withWorkflow(workflow)
        ).build()
        await bus.initialize()
        await bus.start()
        await send(first({ parcelId: '1' }), second({ parcelId: '1' }))

        const states = await persistence.getWorkflowState<ParcelState>({
          workflowStateType: ParcelState,
          field: 'parcelId',
          value: '1',
          includeCompleted: true
        })
        expect(states).toHaveLength(1)
        expect(states[0]).toMatchObject({
          $status: WorkflowStatus.Complete,
          isPacked: true,
          isLabelled: true
        })
      }
    )
  })

  describe('when an instance is new', () => {
    it('should give the handler a state that has the key as lookup returned it', async () => {
      const departsAt = new Date('2030-01-01T00:00:00Z')
      const given: Partial<DepartureState>[] = []
      await run(
        defineWorkflow(DepartureState).startedBy(
          PlanTrip,
          {
            lookup: () => departsAt,
            mapsTo: 'departsAt',
            ifRunning: 'continue'
          },
          (_message, state) => {
            given.push(state)
          }
        )
      )
      await send(PlanTrip({ tripId: '1' }), PlanTrip({ tripId: '2' }))
      expect(given.map(({ $version }) => $version)).toEqual([0, 1])
      expect(given[0].departsAt).toEqual(departsAt)
      expect(given[0].departsAt).toBeInstanceOf(Date)
    })
  })

  describe('when a message has no key that can be stored', () => {
    it.each<[string, unknown, string]>([
      ['undefined', undefined, 'undefined'],
      ['null', null, 'null'],
      ['an empty string', '', 'an empty string'],
      ['an object', { secret: SECRET }, 'an object'],
      ['an array', [SECRET], 'an array'],
      ['NaN', NaN, "a number that isn't finite"],
      ['an invalid Date', new Date(NaN), 'a Date that is invalid'],
      ['long text', SECRET.padEnd(513, 'x'), 'text of 513 characters'],
      ['text with NUL', `${SECRET}\0`, 'text with a NUL character'],
      ['half a pair', `${SECRET}\ud800`, 'text with half of a surrogate pair']
    ])(
      'should dead-letter it at once for %s, saying what was wrong but not the value',
      async (_, key, problem) => {
        let numHandled = 0
        await run(
          defineWorkflow(TripState).startedBy(
            PlanTrip,
            {
              lookup: () => key as string,
              mapsTo: 'tripId',
              ifRunning: 'ignore'
            },
            () => {
              numHandled++
            }
          )
        )
        await send(PlanTrip({ tripId: '1' }))

        expect(queue.deadLetterQueueDepth).toEqual(1)
        expect(numHandled).toEqual(0)
        const written = JSON.stringify([
          logs,
          queue.deadLetterQueue[0].attributes
        ])
        expect(written).toContain('WorkflowKeyInvalid')
        expect(written).toContain(problem)
        expect(written).not.toContain(SECRET)
      }
    )
  })

  describe('when a handler changes the key', () => {
    let numHandled: number

    const createWorkflow = () =>
      defineWorkflow(TripState)
        .startedBy(
          PlanTrip,
          { ...byTripId, ifRunning: 'ignore' },
          ({ tripId, note }) => {
            numHandled++
            return note === 'changes the key'
              ? { tripId: `${tripId}-${SECRET}` }
              : { tripId }
          }
        )
        .when(ChangeTrip, byTripId, ({ newTripId }) => {
          numHandled++
          return { tripId: newTripId }
        })

    beforeEach(() => {
      numHandled = 0
    })

    it.each<[string, Command[], number]>([
      [
        'as it starts',
        [PlanTrip({ tripId: SECRET, note: 'changes the key' })],
        1
      ],
      [
        'later',
        [
          PlanTrip({ tripId: SECRET }),
          ChangeTrip({ tripId: SECRET, newTripId: 'other' })
        ],
        2
      ],
      [
        'by removing it',
        [PlanTrip({ tripId: SECRET }), ChangeTrip({ tripId: SECRET })],
        2
      ]
    ])(
      'should dead-letter the message without a retry %s',
      async (_, messages, expectedHandled) => {
        const persistence = new InMemoryPersistence()
        await run(createWorkflow(), persistence)
        await send(...messages)

        expect(queue.deadLetterQueueDepth).toEqual(1)
        expect(numHandled).toEqual(expectedHandled)
        const written = JSON.stringify([
          logs,
          queue.deadLetterQueue[0].attributes
        ])
        expect(written).toContain('WorkflowKeyChanged')
        expect(written).not.toContain(SECRET)
        expect(await tripsOf(persistence, SECRET)).toHaveLength(
          messages.length - 1
        )
      }
    )
  })

  describe('when a copy of a message arrives while its instance is running', () => {
    it.each([
      ['ignore' as const, 1],
      ['continue' as const, 2]
    ])(
      "should run the handler as ifRunning: '%s' says",
      async (ifRunning, expectedPacked) => {
        const packed: string[] = []
        bus = configure(new InMemoryPersistence(), true)
          .withWorkflow(
            defineWorkflow(TripState).startedBy(
              PlanTrip,
              { ...byTripId, ifRunning },
              async ({ tripId }, _state: Partial<TripState>, ctx) => {
                await ctx.send(PackParcel({ parcelId: tripId }))
              }
            )
          )
          .withHandler(
            handlerFor(PackParcel, ({ parcelId }) => {
              packed.push(parcelId)
            })
          )
          .build()
        await bus.initialize()
        await bus.start()
        await send(PlanTrip({ tripId: '1' }), PlanTrip({ tripId: '1' }))
        await queue.idle()
        expect(packed).toHaveLength(expectedPacked)
      }
    )
  })

  describe('when its instance has completed', () => {
    it('should log at info that the message is ignored, and how to start another', async () => {
      await run(
        defineWorkflow(TripState).startedBy(
          PlanTrip,
          { ...byTripId, ifRunning: 'ignore' },
          (_message, _state, ctx) => ctx.complete()
        )
      )
      await send(PlanTrip({ tripId: SECRET }), PlanTrip({ tripId: SECRET }))
      const infos = logs.filter(({ message }) =>
        message.includes('already completed')
      )
      expect(infos).toHaveLength(1)
      expect(infos[0]).toMatchObject({
        level: 'info',
        meta: {
          mapsTo: 'tripId',
          help: expect.stringContaining("ifCompleted: 'startNew'")
        }
      })
      expect(JSON.stringify(logs)).not.toContain(SECRET)
    })
  })

  describe('when a message arrives before the one that starts the workflow', () => {
    let changed: string[]

    const createWorkflow = (
      ifNotFound?: MessageWorkflowMapping['ifNotFound'],
      lookup: (message: { tripId: string }) => string = byTripId.lookup
    ) =>
      defineWorkflow(TripState)
        .startedBy(PlanTrip, { ...byTripId, ifRunning: 'ignore' }, () => ({}))
        .when(
          ChangeTrip,
          { lookup, mapsTo: 'tripId', ...(ifNotFound && { ifNotFound }) },
          ({ tripId, isOver }, _state, ctx) => {
            changed.push(tripId)
            return isOver ? ctx.complete() : undefined
          }
        )

    beforeEach(() => {
      changed = []
    })

    it.each([undefined, 'ignore' as const])(
      'should drop it with ifNotFound: %s',
      async ifNotFound => {
        await run(createWorkflow(ifNotFound))
        await send(ChangeTrip({ tripId: '1' }), PlanTrip({ tripId: '1' }))
        expect(changed).toEqual([])
        expect(queue.deadLetterQueueDepth).toEqual(0)
      }
    )

    it("should retry it with ifNotFound: 'retry' until the instance is there", async () => {
      await run(createWorkflow('retry'))
      await bus!.send(ChangeTrip({ tripId: '1' }))
      await bus!.send(PlanTrip({ tripId: '1' }))
      await queue.idle()
      expect(changed).toEqual(['1'])
      expect(loggedErrors()[0]).toContain('WorkflowInstanceNotFound')
      expect(queue.deadLetterQueueDepth).toEqual(0)
    })

    it("should retry it if the instance is saved while the bus looks for a completed one, with ifNotFound: 'retry'", async () => {
      class RacingPersistence extends InMemoryPersistence {
        hasRaced = false

        async getWorkflowState<TState extends WorkflowState>(
          query: WorkflowStateQuery<TState>
        ): Promise<TState[]> {
          const states = await super.getWorkflowState(query)
          if (!query.includeCompleted && !states.length && !this.hasRaced) {
            this.hasRaced = true
            await this.saveWorkflowState(
              Object.assign(new TripState(), {
                tripId: '1',
                $workflowId: 'raced',
                $version: 0,
                $status: WorkflowStatus.Running
              })
            )
          }
          return states
        }
      }
      await run(createWorkflow('retry'), new RacingPersistence())
      await send(ChangeTrip({ tripId: '1' }))
      expect(changed).toEqual(['1'])
    })

    it('should drop it if the instance has completed', async () => {
      await run(createWorkflow('retry'))
      await send(
        PlanTrip({ tripId: '1' }),
        ChangeTrip({ tripId: '1', isOver: true }),
        ChangeTrip({ tripId: '1' })
      )
      expect(changed).toEqual(['1'])
      expect(loggedErrors()).toEqual([])
    })

    it('should drop it if its lookup finds no value, since a retry would not either', async () => {
      await run(createWorkflow('retry', () => ''))
      await send(ChangeTrip({ tripId: '1' }))
      expect(loggedErrors()).toEqual([])
      expect(queue.deadLetterQueueDepth).toEqual(0)
    })

    it.each([
      ['too long', 'x'.repeat(513)],
      ['text with NUL', 'a\0b'],
      ['text with half of a surrogate pair', 'a\ud800']
    ])(
      'should drop it if its lookup finds a value that is never a key: %s',
      async (_, tripId) => {
        await run(createWorkflow('retry'))
        await send(ChangeTrip({ tripId }))
        expect(loggedErrors()).toEqual([])
        expect(queue.deadLetterQueueDepth).toEqual(0)
      }
    )

    it('should dead-letter it with an error that names what to check, but not the value', async () => {
      bus = configure(new InMemoryPersistence())
        .withRecoverability(() => deadLetter())
        .withWorkflow(createWorkflow('retry'))
        .build()
      await bus.initialize()
      await bus.start()
      await send(ChangeTrip({ tripId: SECRET }))
      expect(queue.deadLetterQueueDepth).toEqual(1)
      const written = JSON.stringify([
        logs,
        queue.deadLetterQueue[0].attributes
      ])
      expect(written).toContain('WorkflowInstanceNotFound')
      expect(written).not.toContain(SECRET)
    })
  })

  describe('when a transaction that has not ended holds the key', () => {
    const NUM_HELD = 5

    class HoldingPersistence extends InMemoryPersistence {
      numRefused = 0

      override async insertWorkflowState<TState extends WorkflowState>(
        state: TState,
        options: InsertWorkflowStateOptions
      ): Promise<void> {
        if (this.numRefused < NUM_HELD) {
          this.numRefused++
          throw new WorkflowKeyHeld(state.$name, state.$workflowId)
        }
        await super.insertWorkflowState(state, options)
      }
    }

    /**
     * Puts messages back at once, whatever the delay
     */
    class ImpatientQueue extends InMemoryQueue {
      readonly returned: Milliseconds[] = []

      override async returnMessage(
        message: TransportMessage<InMemoryMessage>,
        delay: Milliseconds
      ): Promise<void> {
        this.returned.push(delay)
        await super.returnMessage(message, 0)
      }
    }

    class SettingAsideQueue extends ImpatientQueue {
      readonly setAsideFor: Milliseconds[] = []

      async setAside(
        message: TransportMessage<InMemoryMessage>,
        delay: Milliseconds
      ): Promise<void> {
        this.setAsideFor.push(delay)
        await InMemoryQueue.prototype.returnMessage.call(this, message, 0)
      }
    }

    const holdAndSend = async <TQueue extends InMemoryQueue>(
      heldQueue: TQueue,
      maxAttempts: number
    ) => {
      const persistence = new HoldingPersistence()
      const asked: number[] = []
      const configuration = configure(persistence)
      queue = heldQueue
      bus = configuration
        .withTransport(heldQueue)
        .withRecoverability(({ failedAttempts }) => {
          asked.push(failedAttempts)
          return failedAttempts < maxAttempts ? retry(1) : deadLetter()
        })
        .withWorkflow(
          defineWorkflow(TripState).startedBy(
            PlanTrip,
            { ...byTripId, ifRunning: 'ignore' },
            () => ({})
          )
        )
        .build()
      await bus.initialize()
      await bus.start()
      await send(PlanTrip({ tripId: '1' }))
      return { trips: await tripsOf(persistence, '1'), asked }
    }

    const expectPatient = (delays: Milliseconds[]) =>
      delays.forEach(delay => {
        expect(delay).toBeGreaterThanOrEqual(2_000)
        expect(delay).toBeLessThanOrEqual(5_000)
      })

    it('should set the message aside for a few seconds without asking the policy, until the key is free', async () => {
      const heldQueue = new SettingAsideQueue({ receiveTimeoutMs: 20 })
      const { trips, asked } = await holdAndSend(heldQueue, 1)
      expect(trips).toHaveLength(1)
      expect(asked).toEqual([])
      expect(heldQueue.setAsideFor).toHaveLength(NUM_HELD)
      expectPatient(heldQueue.setAsideFor)
      expect(heldQueue.deadLetterQueueDepth).toEqual(0)
    })

    it('should retry it after a few seconds when the policy would dead-letter it, on a transport that cannot set it aside', async () => {
      const heldQueue = new ImpatientQueue({ receiveTimeoutMs: 20 })
      const { trips, asked } = await holdAndSend(heldQueue, 3)
      expect(trips).toHaveLength(1)
      expect(asked).toEqual([1, 2, 3, 4, 5])
      expect(heldQueue.returned.slice(0, 2)).toEqual([1, 1])
      expectPatient(heldQueue.returned.slice(2))
      expect(heldQueue.deadLetterQueueDepth).toEqual(0)
    })

    it('should not log it as an error', async () => {
      await holdAndSend(new SettingAsideQueue({ receiveTimeoutMs: 20 }), 1)
      const unsuccessful = logs.filter(({ message }) =>
        message.includes('unsuccessfully handled')
      )
      expect(unsuccessful.map(({ level }) => level)).toEqual(
        Array.from({ length: NUM_HELD }, () => 'warn')
      )
    })
  })

  describe('when the persistence cannot keep keys unique', () => {
    const keyedWorkflow = defineWorkflow(TripState).startedBy(
      PlanTrip,
      { ...byTripId, ifRunning: 'ignore' },
      () => ({})
    )
    const unkeyedWorkflow = defineWorkflow(TripState).startedBy(
      PlanTrip,
      () => ({})
    )

    class ObservedPersistence extends InMemoryPersistence {
      isInitialized = false
      transactions: PersistenceTransaction[] = []
      numRolledBack = 0

      async initialize(): Promise<void> {
        this.isInitialized = true
      }

      async beginTransaction(): Promise<PersistenceTransaction> {
        const transaction = await super.beginTransaction()
        const rollback = transaction.rollback.bind(transaction)
        transaction.rollback = async () => {
          this.numRolledBack++
          await rollback()
        }
        this.transactions.push(transaction)
        return transaction
      }
    }

    it('should fail at startup before it connects if there is no insertWorkflowState', async () => {
      const persistence = Object.assign(new ObservedPersistence(), {
        insertWorkflowState: undefined
      }) as unknown as ObservedPersistence
      const error = await initializationError(
        configure(persistence).withWorkflow(keyedWorkflow)
      )
      expect(error).toBeInstanceOf(WorkflowKeysNotSupported)
      expect((error as Error).message).toContain('ObservedPersistence')
      expect((error as Error).message).toContain(TripState.NAME)
      expect(persistence.isInitialized).toEqual(false)
    })

    it('should fail at startup if a subclass only overrides saveWorkflowState, which inserts would bypass', async () => {
      class EncryptingPersistence extends InMemoryPersistence {
        async saveWorkflowState<TState extends WorkflowState>(state: TState) {
          await super.saveWorkflowState({ ...state, note: 'encrypted' })
        }
      }
      expect(
        await initializationError(
          configure(new EncryptingPersistence()).withWorkflow(keyedWorkflow)
        )
      ).toBeInstanceOf(WorkflowKeysNotSupported)
      expect(
        await initializationError(
          configure(new EncryptingPersistence()).withWorkflow(unkeyedWorkflow)
        )
      ).toBeUndefined()
    })

    it.each<
      [
        string,
        (
          transaction: PersistenceTransaction,
          saveWorkflowState: PersistenceTransaction['saveWorkflowState']
        ) => PersistenceTransaction
      ]
    >([
      [
        'assigned',
        (t, saveWorkflowState) => Object.assign(t, { saveWorkflowState })
      ],
      ['spread', (t, saveWorkflowState) => ({ ...t, saveWorkflowState })],
      [
        'inherited',
        (t, saveWorkflowState) =>
          Object.assign(Object.create(t), { saveWorkflowState })
      ],
      [
        'in a Proxy',
        (t, saveWorkflowState) =>
          new Proxy(t, {
            get: (target, property, receiver) =>
              property === 'saveWorkflowState'
                ? saveWorkflowState
                : Reflect.get(target, property, receiver)
          })
      ]
    ])(
      'should fail at startup with withOutbox() if a wrapper only overrides saveWorkflowState of its transactions, %s',
      async (_, wrap) => {
        class EncryptingPersistence extends InMemoryPersistence {
          override async beginTransaction(): Promise<PersistenceTransaction> {
            const transaction = await super.beginTransaction()
            const save = transaction.saveWorkflowState
            return wrap(transaction, async state =>
              save({ ...state, note: 'encrypted' })
            )
          }
        }
        const error = await initializationError(
          configure(new EncryptingPersistence(), true).withWorkflow(
            keyedWorkflow
          )
        )
        expect(error).toMatchObject({
          reason: WorkflowKeysNotSupportedReason.OnlySaveOverridden,
          workflowName: TripState.NAME
        })
      }
    )

    it('should start if a wrapper overrides both', async () => {
      class EncryptingPersistence extends InMemoryPersistence {
        override async beginTransaction(): Promise<PersistenceTransaction> {
          const transaction = await super.beginTransaction()
          return {
            ...transaction,
            saveWorkflowState: async state =>
              transaction.saveWorkflowState({ ...state, note: 'encrypted' }),
            insertWorkflowState: async (state, options) =>
              transaction.insertWorkflowState!(
                { ...state, note: 'encrypted' },
                options
              )
          }
        }
      }
      expect(
        await initializationError(
          configure(new EncryptingPersistence(), true).withWorkflow(
            keyedWorkflow
          )
        )
      ).toBeUndefined()
    })

    it('should save nothing in a transaction that only overrides saveWorkflowState after startup', async () => {
      class LaterEncryptingPersistence extends ObservedPersistence {
        override async beginTransaction(): Promise<PersistenceTransaction> {
          const transaction = await super.beginTransaction()
          return this.transactions.length === 1
            ? transaction
            : { ...transaction, saveWorkflowState: async () => undefined }
        }

        override async initialize(): Promise<void> {
          await InMemoryPersistence.prototype.initialize.call(this, {
            workflows: [{ workflowStateType: TripState, lookupFields: [] }],
            verifyResources: false
          })
        }
      }
      const persistence = new LaterEncryptingPersistence()
      bus = configure(persistence, true)
        .withRecoverability(() => deadLetter())
        .withWorkflow(keyedWorkflow)
        .build()
      await bus.initialize()
      await bus.start()
      await send(PlanTrip({ tripId: '1' }))
      expect(queue.deadLetterQueueDepth).toEqual(1)
      expect(loggedErrors().join()).toContain('WorkflowKeysNotSupported')
      expect(await tripsOf(persistence, '1')).toEqual([])
    })

    it('should fail at startup with withOutbox() if its transactions have no insertWorkflowState', async () => {
      class HalfDonePersistence extends ObservedPersistence {
        async beginTransaction(): Promise<PersistenceTransaction> {
          const transaction = await super.beginTransaction()
          transaction.insertWorkflowState = undefined
          return transaction
        }
      }
      const persistence = new HalfDonePersistence()
      const error = await initializationError(
        configure(persistence, true).withWorkflow(keyedWorkflow)
      )
      expect(error).toBeInstanceOf(WorkflowKeysNotSupported)
      expect((error as Error).message).toContain('HalfDonePersistence')
      expect(persistence.numRolledBack).toEqual(1)
      // Without the outbox no workflow is saved in a transaction
      expect(
        await initializationError(
          configure(new HalfDonePersistence()).withWorkflow(keyedWorkflow)
        )
      ).toBeUndefined()
    })

    it('should begin no transaction at startup for workflows without keys', async () => {
      const unkeyed = new ObservedPersistence()
      const keyed = new ObservedPersistence()
      await initializationError(
        configure(unkeyed, true).withWorkflow(unkeyedWorkflow)
      )
      await initializationError(
        configure(keyed, true).withWorkflow(keyedWorkflow)
      )
      expect(unkeyed.transactions).toHaveLength(0)
      expect(keyed.transactions).toHaveLength(1)
      expect(keyed.numRolledBack).toEqual(1)
    })
  })

  describe('when what is provisioned is listed', () => {
    const workflowsGivenTo = async (workflow: any) => {
      const given: unknown[] = []
      class ListingPersistence extends InMemoryPersistence {
        async initialize(options?: { workflows: unknown[] }): Promise<void> {
          given.push(...(options?.workflows ?? []))
        }
      }
      expect(
        await initializationError(
          configure(new ListingPersistence()).withWorkflow(workflow)
        )
      ).toBeUndefined()
      return given
    }

    it('should say which workflows have a key, and that its field is looked up', async () => {
      expect(
        await workflowsGivenTo(
          defineWorkflow(TripState)
            .startedBy(
              PlanTrip,
              { ...byTripId, ifRunning: 'ignore' },
              () => ({})
            )
            .when(ChangeTrip, () => ({}))
        )
      ).toEqual([
        {
          workflowStateType: TripState,
          lookupFields: ['$workflowId', 'tripId'],
          hasKey: true
        }
      ])
    })

    it('should give a persistence the same as before for a workflow without one', async () => {
      expect(
        await workflowsGivenTo(
          defineWorkflow(TripState)
            .startedBy(PlanTrip, () => ({}))
            .when(ChangeTrip, byTripId, () => ({}))
        )
      ).toEqual([{ workflowStateType: TripState, lookupFields: ['tripId'] }])
    })
  })

  describe('when the mappings cannot be used', () => {
    const start = (
      message: MessageDeclaration<any>,
      mapping: Partial<Record<keyof WorkflowStartMapping, unknown>> | undefined,
      workflow: any = defineWorkflow(TripState)
    ) =>
      mapping === undefined
        ? workflow.startedBy(message, () => ({}))
        : workflow.startedBy(message, mapping, () => ({}))
    const valid = { ...byTripId, ifRunning: 'ignore' }

    it.each<[string, () => any, string]>([
      ['without ifRunning', () => start(PlanTrip, byTripId), 'ifRunning'],
      [
        'with an unknown ifRunning',
        () => start(PlanTrip, { ...byTripId, ifRunning: 'restart' }),
        'ifRunning'
      ],
      [
        'with an unknown ifCompleted',
        () => start(PlanTrip, { ...valid, ifCompleted: 'restart' }),
        'ifCompleted'
      ],
      [
        'without a lookup',
        () => start(PlanTrip, { ...valid, lookup: undefined }),
        'lookup'
      ],
      [
        'with a misspelt option',
        () => start(PlanTrip, { ...valid, ifcompleted: 'startNew' } as {}),
        'ifcompleted'
      ],
      [
        'with an unknown ifNotFound in when()',
        () =>
          defineWorkflow(TripState)
            .startedBy(PlanTrip, () => ({}))
            .when(
              ChangeTrip,
              { ...byTripId, ifNotFound: 'Retry' as 'retry' },
              () => ({})
            ),
        'ifNotFound'
      ],
      [
        'without a mapsTo',
        () => start(PlanTrip, { ...valid, mapsTo: undefined }),
        'mapsTo'
      ],
      [
        "with a mapsTo of the bus' own",
        () => start(PlanTrip, { ...valid, mapsTo: '$workflowId' }),
        '$workflowId'
      ],
      [
        'when only one start has one',
        () => start(ChangeTrip, undefined, start(PlanTrip, valid)),
        ChangeTrip.NAME
      ],
      [
        'when they map to different fields',
        () =>
          start(
            ChangeTrip,
            { ...valid, mapsTo: 'note' },
            start(PlanTrip, valid)
          ),
        'note'
      ],
      [
        'when they have a different ifRunning',
        () =>
          start(
            ChangeTrip,
            { ...valid, ifRunning: 'continue' },
            start(PlanTrip, valid)
          ),
        "'continue'"
      ],
      [
        'when a message is also handled with when()',
        () => start(PlanTrip, valid).when(PlanTrip, byTripId, () => ({})),
        'when()'
      ]
    ])(
      'should fail at startup %s, naming the workflow and the problem',
      async (_, createWorkflow, named) => {
        const error = await initializationError(
          configure(new InMemoryPersistence()).withWorkflow(createWorkflow())
        )
        expect(error).toBeInstanceOf(WorkflowKeyMisconfigured)
        const { message } = error as Error
        expect(message).toContain(TripState.NAME)
        expect(message).toContain(named)
      }
    )

    it.each([
      ['without a lookup', { ...valid, lookup: undefined }, 'lookup'],
      ['that is undefined', undefined, 'undefined']
    ])(
      'should fail in the same way for a class workflow with a mapping %s',
      async (_, mapping, named) => {
        class TripWorkflow extends Workflow<TripState> {
          configureWorkflow(mapper: WorkflowMapper<TripState, any>): void {
            const { startedBy } = mapper.withState(TripState) as any
            startedBy.call(mapper, PlanTrip, 'plan', mapping)
          }

          plan() {
            return {}
          }
        }
        const error = await initializationError(
          configure(new InMemoryPersistence()).withWorkflow(TripWorkflow)
        )
        expect(error).toBeInstanceOf(WorkflowKeyMisconfigured)
        expect((error as Error).message).toContain('TripWorkflow')
        expect((error as Error).message).toContain(named)
      }
    )

    it('should throw when there is a mapping but no handler', () => {
      expect(() =>
        (defineWorkflow(TripState) as any).startedBy(PlanTrip, valid)
      ).toThrow(WorkflowKeyMisconfigured)
    })

    it('should throw when the mapping is undefined, rather than start an instance for each message', () => {
      expect(() =>
        (defineWorkflow(TripState) as any).startedBy(
          PlanTrip,
          undefined,
          () => ({})
        )
      ).toThrow(WorkflowKeyMisconfigured)
    })
  })

  describe('when another handler of a message with an invalid key sends something', () => {
    it('should send nothing, since the message is dead-lettered with it', async () => {
      const sent: string[] = []
      bus = configure(new InMemoryPersistence())
        .withWorkflow(
          defineWorkflow(TripState).startedBy(
            PlanTrip,
            { ...byTripId, ifRunning: 'ignore' },
            () => ({})
          )
        )
        .withHandler(
          handlerFor(PlanTrip, async (_message, _attributes, ctx) =>
            ctx.send(PackParcel({ parcelId: '1' }))
          )
        )
        .withHandler(
          handlerFor(PackParcel, ({ parcelId }) => {
            sent.push(parcelId)
          })
        )
        .build()
      await bus.initialize()
      await bus.start()
      await send(PlanTrip({ tripId: '' }))
      expect(queue.deadLetterQueueDepth).toEqual(1)
      expect(sent).toEqual([])
    })
  })
})
